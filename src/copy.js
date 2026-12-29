import { money, addressLine } from './agent.js';

// The ways a payment page offers (payment.js `onlineWays`), as "KNET or Apple Pay". Apple Pay keeps its own name.
const WAY_NAMES = { en: { KNET: 'KNET', CARD: 'card', APPLE_PAY: 'Apple Pay' }, ar: { KNET: 'كي نت', CARD: 'بطاقة', APPLE_PAY: 'Apple Pay' } };
const DEFAULT_WAYS = ['KNET', 'CARD'];
export const waysText = (lang, ways) => {
  const names = (ways?.length ? ways : DEFAULT_WAYS).map((w) => WAY_NAMES[lang === 'ar' ? 'ar' : 'en'][w] || w);
  const or = lang === 'ar' ? ' أو ' : ' or ';
  return names.length > 1 ? `${names.slice(0, -1).join(lang === 'ar' ? '، ' : ', ')}${or}${names.at(-1)}` : names[0];
};
const PAYMENT = {
  en: { ONLINE: (ways) => `payment link (${waysText('en', ways)})`, CASH: 'cash on delivery', CARD: 'card on delivery' },
  ar: { ONLINE: (ways) => `رابط دفع (${waysText('ar', ways)})`, CASH: 'كاش عند الاستلام', CARD: 'بطاقة عند الاستلام' },
};
// A pickup order is paid at the branch, not "on delivery".
const PICKUP_PAYMENT = { en: { CASH: 'cash at pickup', CARD: 'card at pickup' }, ar: {} };
// The way the customer asked to pay when the restaurant does not take it, named in the review so the switch is not silent.
const REFUSED = { en: { CASH: 'cash', CARD: 'card on delivery', ONLINE: 'online payment' }, ar: { CASH: 'الكاش', CARD: 'البطاقة عند الاستلام', ONLINE: 'الدفع أونلاين' } };
const paymentLine = (lang, paymentMethod, orderType, refused, ways) => {
  const named = PAYMENT[lang][paymentMethod];
  const label = (orderType === 'PICKUP' && PICKUP_PAYMENT[lang][paymentMethod]) || (typeof named === 'function' ? named(ways) : named) || paymentMethod;
  const note = refused && refused !== paymentMethod && REFUSED[lang][refused];
  if (lang === 'ar') return `الدفع: ${label}${note ? ` (${note} غير متوفر حالياً)` : ''}`;
  return `Payment: ${label}${note ? ` (${note} is not available)` : ''}`;
};

/**
 * The money lines of the order summary, from the same arithmetic as the website (pricing.js): what a promo code
 * takes off or why it does not count, the delivery fee, service charge and tax when the restaurant has them.
 * `promo` is { code } for the customer's code, or null.
 */
const WORDS = {
  en: {
    discount: (code, amount) => `Discount (code ${code}): −${money(amount)}`,
    shortfall: (code, more) => `Code ${code} is not applied: add ${money(more)} more to use it.`,
    deliveryOnly: (code) => `Code ${code} is for delivery orders, so it is not applied.`,
    fee: (amount) => `Delivery fee: ${money(amount)}`,
    freeFee: (code) => `Delivery fee: free with code ${code}`,
    service: (amount) => `Service charge: ${money(amount)}`,
    tax: (amount) => `Tax: ${money(amount)}`,
    total: (amount) => `Total: ${money(amount)}`,
    notes: (text) => `Notes: ${text}`,
  },
  ar: {
    // No minus sign: in a right-to-left line it shows on the wrong side of the number. "الخصم" says it is taken off.
    discount: (code, amount) => `الخصم (كود ${code}): ${money(amount, 'ar')}`,
    shortfall: (code, more) => `كود ${code} ما انحسب: أضف ${money(more, 'ar')} عشان تستخدمه.`,
    deliveryOnly: (code) => `كود ${code} للتوصيل بس، فما انحسب.`,
    fee: (amount) => `رسوم التوصيل: ${money(amount, 'ar')}`,
    freeFee: (code) => `رسوم التوصيل: مجاناً بكود ${code}`,
    service: (amount) => `رسوم الخدمة: ${money(amount, 'ar')}`,
    tax: (amount) => `الضريبة: ${money(amount, 'ar')}`,
    total: (amount) => `الإجمالي: ${money(amount, 'ar')}`,
    notes: (text) => `ملاحظات: ${text}`,
  },
};
const promoLine = (lang, promo, pricing, orderType) => {
  if (!promo) return null;
  const w = WORDS[lang];
  if (pricing.shortfall > 0) return w.shortfall(promo.code, pricing.shortfall);
  if (pricing.discount > 0) return w.discount(promo.code, pricing.discount);
  return !pricing.freeDelivery && orderType === 'PICKUP' ? w.deliveryOnly(promo.code) : null;
};
const feeLine = (lang, promo, pricing) => (pricing.freeDelivery && promo ? WORDS[lang].freeFee(promo.code) : WORDS[lang].fee(pricing.deliveryFee));
const chargeLines = (lang, pricing) => [pricing.serviceCharge > 0 ? WORDS[lang].service(pricing.serviceCharge) : null, pricing.tax > 0 ? WORDS[lang].tax(pricing.tax) : null];

/** The cart, then what is added to it, then the total: the order summary's money lines, for "what is my total". */
const totalLines = (lang, { cart, pricing, promo = null, orderType, area = null }) =>
  [
    cart,
    promoLine(lang, promo, pricing, orderType),
    orderType === 'PICKUP' ? null : `${feeLine(lang, promo, pricing)}${area ? ` (${area})` : ''}`,
    ...chargeLines(lang, pricing),
    WORDS[lang].total(pricing.total),
  ]
    .filter((line) => line !== null)
    .join('\n');

// "Call us" lines for when nobody on the team is alerted on WhatsApp (no team number is set): the customer must not
// be told that someone will get back to them here. `contact` is the restaurant's phone from its website settings.
const dictionary = {
  en: {
    reviewOrder: ({ cart, customer: c, orderType, pricing, promo = null, paymentMethod, onlineWays, paymentRefused, hasPin, branch, requested = null }) =>
      [
        'Please check your order:',
        cart,
        promoLine('en', promo, pricing, orderType),
        orderType === 'PICKUP'
          ? branch
            ? `Pickup from our ${branch.name} branch (ready about ${branch.prep} min after you confirm)`
            : 'Pickup from the restaurant'
          : `${feeLine('en', promo, pricing)}\nDeliver to: ${addressLine(c, 'en')}${hasPin ? (c.block && c.building ? ' (map pin received)' : ' (the driver follows your map pin)') : ''}`,
        ...chargeLines('en', pricing),
        requested ? `Requested time: ${requested}` : null,
        c.notes ? WORDS.en.notes(c.notes) : null,
        paymentLine('en', paymentMethod, orderType, paymentRefused, onlineWays),
        WORDS.en.total(pricing.total),
        '',
        'Tap "Confirm order" or reply "yes" — or tell me what to change.',
      ]
        .filter((line) => line !== null)
        .join('\n'),
    promoAdded: (code, title) => `Code ${code} is added${title ? ` (${title})` : ''}. You will see it in your order summary.`,
    promoInvalid: (code) => `Sorry, the code "${code}" is not valid or has ended.`,
    promoRemoved: 'The promo code is removed.',
    promoEnded: (code) => `The code ${code} is no longer valid, so I took it off. Here is your order again:`,
    technicalProblem: 'Sorry, something went wrong on our side. Please send that again in a moment.',
    interrupted: 'Sorry, I was restarted while reading your last message and may have missed it. Please send it again.',
    cannotCheckNow: 'I cannot reach the restaurant\'s system right now to check delivery and prices, so I have not placed your order. Your cart is saved: please send "my order" again in a few minutes.',
    teamUnreachable: (contact = null) => `I could not reach our team on WhatsApp just now. ${contact ? `Please call us on ${contact}.` : 'Please contact the restaurant directly.'}`,
    confirmButton: 'Confirm order',
    changeButton: 'Change something',
    confirmPrompt: 'Confirm this order?',
    whatToChange: 'Sure — what would you like to change?',
    unsupportedMessage: 'I can read text messages, voice notes and location pins. Please type or record what you would like.',
    unclearVoice: 'Sorry, I could not make out that voice note. Could you say it again, or type your order?',
    voiceTooLong: 'That voice note is too long for me. Please send a shorter one, or type your order.',
    tooManyMessages: 'I have had a lot of messages from you in a short time, so I am pausing for a little while. Please try again later, or order on our website.',
    aiUnavailable: 'Our ordering assistant is offline for a moment — please try again shortly.',
    closed: (hours) => `We are closed right now.${hours ? ` Working hours: ${hours}.` : ''} You can still tell me what you would like and order once we open.`,
    minimumOrder: (min) => `The minimum order is ${money(min)} — shall I add something else?`,
    // What a pin leaves to ask: the area, the house or building number, or both.
    pinNeeds: (area, building) =>
      `Thanks, I have your location pin. ${area && building ? 'Which area is it in, and what is your house or building number?' : area ? 'Which area is it in? (for example Fintas or Salmiya)' : 'What is your house or building number?'}`,
    areaCheck: (area) => `Just to check, is your area *${area}*?`,
    areaYes: 'Yes',
    areaNo: 'No, another area',
    // Said once, when the delivery area becomes known. fee null = the area charges by block and the block is not known yet.
    deliveryTerms: (area, fee, min) =>
      `Delivery to ${area}: ${fee === null ? 'the fee depends on your block, so I will show it once I have your block' : `fee ${money(fee)}`}${min > 0 ? `, minimum order ${money(min)}` : ''}.`,
    orderPlaced: (number, total, items) =>
      `Order ${number} is confirmed.${items ? `\n${items}` : ''}\nTotal: ${money(total)}. The kitchen has it and I will keep you posted here.`,
    payNow: (number, total, link, items, ways) =>
      `Order ${number} is reserved — total ${money(total)}.${items ? `\n${items}` : ''}\nPay securely with ${waysText('en', ways)} here:\n${link}\n\nThe kitchen starts as soon as the payment goes through.`,
    welcome: 'Welcome to Modawrah! 👋 You can order by text or voice note. What would you like to do?',
    menuPrompt: 'How can I help you?',
    menuButton: 'Main menu',
    menuTitle: 'Modawrah',
    menuRows: [
      { id: 'menu:browse', title: 'Browse the menu', description: 'Categories, items and prices' },
      { id: 'menu:pickup', title: 'Pickup branches', description: 'Order ahead and collect from a branch' },
      { id: 'menu:track', title: 'Track my order', description: 'Status of your latest order' },
      { id: 'menu:pay', title: 'Payment link', description: 'Pay for your order online' },
      { id: 'menu:complaint', title: 'Complaint / support', description: 'Report a problem to our team' },
      { id: 'menu:team', title: 'Talk to our team', description: 'Chat with a staff member' },
    ],
    pickupIntro: 'Choose the branch you want to pick up from:',
    branchesButton: 'Branches',
    pickupUnavailable: 'Pickup is not available right now, but we can deliver to you.',
    branchRow: (open, hours, prep) => `${open ? 'Open now' : 'Closed now'}${hours && hours !== 'closed' ? ` · ${hours === '24h' ? '24 hours' : hours}` : ''} · ready in ~${prep} min`,
    branchChosen: ({ name, open, hours, opens, prep, details }) =>
      [
        `📍 ${name} branch`,
        hours ? `Today: ${hours === '24h' ? 'open 24 hours' : hours === 'closed' ? 'closed' : hours}` : null,
        open ? `Open now — your order is ready about ${prep} minutes after you confirm it.` : `Closed now${opens ? ` — opens at ${opens}` : ''}. Choose another branch, or order once it opens.`,
        details || null,
        '',
        `Pickup from ${name} is set. What would you like to order?`,
      ]
        .filter((line) => line !== null)
        .join('\n'),
    browseButton: 'Browse the menu',
    changeBranchButton: 'Change branch',
    reviewButton: 'Review my order',
    branchClosed: (name, opens) => `Our ${name} branch is closed right now${opens ? ` and opens at ${opens}` : ''}. Please choose another branch or order for delivery.`,
    // The list is only spelled out while it is short; 100+ areas would bury the message.
    areaNotCovered: (area, areas) =>
      areas.length <= 12
        ? `Sorry, we do not deliver to ${area} yet. We deliver to: ${areas.join(', ')}. You can also pick up your order from one of our branches.`
        : `Sorry, we do not deliver to ${area} yet. If that is not the exact area name, send it again (e.g. "Jabriya" or "Sabah Al-Ahmad"). You can also pick up your order from one of our branches.`,
    zoneBranchClosed: (area, opens) =>
      `The branch that delivers to ${area} is closed right now${opens ? ` and opens at ${opens}` : ''}. You can order for later once it opens.`,
    menuPageBody: 'Browse the full menu with photos, add everything you want with + / −, then press "Send order". Your order comes straight back to this chat.',
    menuPageButton: 'Open menu',
    flowHeader: 'Modawrah menu',
    flowBody: 'Tap "Open menu", choose a quantity for everything you want, then press "Add to order" — all in one go.',
    flowButton: 'Open menu',
    nothingPicked: 'You did not choose any quantities. Tap "Open menu" again and pick a quantity for the items you want.',
    catalogHeader: 'Modawrah menu',
    // WhatsApp names the cart's button itself ("Send to business" on WhatsApp Web), so the text does not quote it.
    catalogBody: 'Browse, tap an item to add it to your cart, then send the cart here.',
    catalogFirst: 'Tap an item to add it to your cart. There is more in the next message, and it all goes in the same cart.',
    catalogMore: 'Add these to the same cart, then send the cart here.',
    catalogWhole: 'Our full menu with photos 👇\nOpen it, add what you like to your cart, then send the cart here.',
    cartUnavailable: 'Sorry, the items in your cart are no longer available. Type "menu" to see what we have today.',
    someUnavailable: 'Some items in your cart are no longer available and were left out.',
    browseIntro: 'Choose a category:',
    chatMenuTitle: '📋 *Our menu*',
    chatMenuHow: ([first, second]) =>
      `To order, type or send a voice note, for example: "2 ${first}${second ? ` and 1 ${second}` : ''}".\nOr tap *Categories* and pick what you want.`,
    categoriesButton: 'Categories',
    itemsIntro: (category) => `${category} — tap an item to order it:`,
    itemsButton: 'Items',
    moreItems: 'More items…',
    wantItem: (name) => `I'd like ${name}`,
    onlinePaymentOff: 'Online payment is not available right now — you can pay cash or card on delivery.',
    noOrderToPay: 'You have no order waiting for payment yet. Tell me what you would like, and once the order is confirmed I will send the link for the exact amount.',
    kitchenPayOnline: (n) => `Order ${n}: customer switched to online payment — link sent.`,
    complaintAsk: 'Sorry to hear that. Please describe the problem (text or voice note) and I will pass it to our team.',
    complaintSorry: 'We are really sorry about this 🙏',
    complaintLogged: (ref, contact = null, alerted = true) =>
      alerted
        ? `Your complaint is logged as ${ref}. Our team will review it and contact you shortly.`
        : `Your complaint is logged as ${ref}.${contact ? ` For a quick answer, please call us on ${contact}.` : ''}`,
    kitchenComplaint: (ref, phone, order, text, requested = null) => `Complaint ${ref} from ${phone}${order ? ` (order ${order}${requested ? `, requested for ${requested}` : ''})` : ''}: "${text}"`,
    kitchenComplaintLive: (ref, phone, order, status, text, requested = null) =>
      `URGENT complaint ${ref} from ${phone}: order ${order}${requested ? `, requested for ${requested},` : ''} is not delivered yet (${status}): "${text}"`,
    kitchenComplaintMore: (ref, phone, order, text, live = false, requested = null) =>
      `${live ? 'URGENT, ' : ''}more on complaint ${ref} from ${phone}${order ? ` (order ${order}${live ? ', not delivered yet' : ''}${requested ? `, requested for ${requested}` : ''})` : ''}: "${text}"`,
    paymentReceived: (number) => `Payment received for order ${number} — thank you! The kitchen is starting on it now.`,
    paymentFailed: (number) => `The payment for order ${number} did not go through and nothing was charged. You can try the link again, or send "link" for a new one.`,
    // An online order is never turned into cash or card on delivery when its link fails: it waits, unpaid.
    payLinkLater: (number) => `Order ${number} is reserved, but the payment link could not be made just now. It is not confirmed yet and nothing was charged. Send "link" in a moment and I will try again.`,
    payLinkMissing: (number, contact = null) =>
      `Order ${number} was received, but its payment page could not be prepared, so it is not confirmed and nothing was charged.${contact ? ` Please call us on ${contact} to complete it.` : ' Please contact the restaurant to complete it.'}`,
    paymentPageDown: 'The payment page could not be opened just now, so the order was not placed and nothing was charged. Here is your order again, to confirm in a moment:',
    reviewChanged: 'Something in your order changed since the summary (a price, a fee or what is available), so it was not placed. Here is the order as it stands now:',
    reviewOutdated: 'That button belongs to an earlier summary. Here is your order as it stands now:',
    totalChanged: (n, shown, real, contact) => `Order ${n} needs a price check. The restaurant's system returned ${money(real)}, while your summary showed ${money(shown)}. Please wait for the team to check it before paying or ordering again.${contact ? ` You can call us on ${contact}.` : ''}`,
    priceNotConfirmed: (contact = null) =>
      `The restaurant's system priced this order differently from your summary, so it was not placed and nothing was charged. Please try again in a few minutes.${contact ? ` You can also call us on ${contact}.` : ''}`,
    kitchenPriceDisagree: (phone, shown, real) =>
      `PRICE CHECK: the website refused a WhatsApp order from ${phone}: the bot's total was ${money(shown)}${real === null ? '' : `, the website's ${money(real)}`}. Nothing was placed. Please check the menu prices, delivery fees and promo codes.`,
    orderPendingCheck: (contact = null) =>
      `I am still checking whether your earlier order went through, so I cannot take another one yet. I will message you here as soon as I know.${contact ? ` You can also call us on ${contact}.` : ''}`,
    orderDidNotGoThrough: 'Your earlier order did not go through and nothing was charged. Your items are still in your cart: send "my order" to see it again.',
    kitchenUncertain: (name, phone, total) =>
      `CHECK NEEDED: the website did not answer when ${name || 'a customer'} (${phone}) placed a WhatsApp order of ${money(total)}. It may or may not be in the dashboard. The customer has no confirmation yet and cannot order again until this is settled.`,
    kitchenPaymentProblem: (n, phone) => `Order ${n} (${phone}): online payment was chosen but no payment page could be made. It is NOT paid. Please contact the customer.`,
    kitchenTotalMismatch: (n, shown, real) => `Order ${n}: the website's total is ${money(real)}, the customer was shown ${money(shown)}. Please check before preparing.`,
    unpaidCancelled: (number) => `Order ${number} was not paid, so it was cancelled and nothing was charged. Send me your order again whenever you are ready.`,
    noPaymentNow: 'We cannot take payment on WhatsApp right now, so I cannot place the order here. Please order on our website, or try again a little later.',
    orderFailed: 'Something went wrong placing your order. Nothing was charged — please try again in a moment.',
    // The website did not answer in time: the order may or may not have gone through, so the customer is not told to try again.
    orderUnsure: (contact) =>
      `The restaurant's system did not answer in time, so I cannot tell yet whether your order went through. Please do not send it again: I am checking, and I will message you here as soon as I know.${contact ? ` You can also call us on ${contact}.` : ''}`,
    statusUnavailable: 'I cannot reach the order system right now. Please ask again in a moment.',
    status: {
      CONFIRMED: (n) => `Order ${n} is confirmed by the kitchen.`,
      PREPARING: (n) => `Order ${n} is being prepared.`,
      READY: (n, type, branch) =>
        type === 'PICKUP' ? `Order ${n} is ready for pickup${branch ? ` at our ${branch} branch` : ''}!` : `Order ${n} is ready and on its way to you.`,
      OUT_FOR_DELIVERY: (n) => `Order ${n} is out for delivery 🛵`,
      REACHED: (n) => `Our driver has reached your location with order ${n}.`,
      DELIVERED: (n) => `Order ${n} has been delivered.`,
      CANCELLED: (n) => `Order ${n} was cancelled. Contact us if this was a mistake.`,
    },
    statusLabel: {
      // An order paid online stays PENDING on the website until it is paid: that one is AWAITING_PAYMENT here.
      AWAITING_PAYMENT: 'waiting for payment',
      PENDING: 'received, waiting for the kitchen',
      CONFIRMED: 'confirmed',
      PREPARING: 'being prepared',
      READY: 'ready',
      OUT_FOR_DELIVERY: 'out for delivery',
      REACHED: 'driver has arrived',
      DELIVERED: 'delivered',
      CANCELLED: 'cancelled',
    },
    askReceipt: (n) => `Did you receive order ${n} in good condition?`,
    received: 'Yes, received',
    notReceived: 'Not yet',
    receiptThanks: 'Wonderful, enjoy your meal!',
    receiptProblem: (contact = null, alerted = true) =>
      alerted
        ? 'Sorry about that. I have alerted the restaurant and someone will contact you right away.'
        : contact
          ? `Sorry about that. Please call us on ${contact} so we can sort it out right away.`
          : 'Sorry about that. Please contact the restaurant so we can sort it out.',
    askRating: 'How was everything? Rate your experience from 1 to 5.',
    invalidRating: 'Please reply with a number from 1 to 5.',
    askComments: 'Thank you! Any comments on the food, the delivery or our service? Reply "no" to skip.',
    feedbackThanks: 'Thank you for your feedback — it goes straight to the team. See you next time!',
    lastOrderStatus: (n, status) => `Your last order ${n} is currently: ${dictionary.en.statusLabel[status] || String(status).toLowerCase()}.`,
    // An online order not paid yet: never "waiting for the kitchen" (the kitchen does not see it before it is paid).
    awaitingPayment: (n, total, link, ways) =>
      `Your last order ${n} is currently: waiting for payment. The kitchen starts once it is paid.${link ? `\nPay${Number.isFinite(total) ? ` ${money(total)}` : ''} securely with ${waysText('en', ways)} here:\n${link}` : ''}`,
    // After a restart on a host without a disk the bot no longer knows the order, so it never says "you have none".
    noOrders: (contact = null) => `I cannot find a recent order from this number.${contact ? ` If you ordered earlier, please call us on ${contact} to check on it.` : ' If you ordered earlier, please check with the restaurant.'}`,
    cartCleared: 'Your cart is empty now. What would you like?',
    cartIntro: 'Here is your cart:',
    cartEmpty: 'Your cart is empty. What would you like to order?',
    // Prices first (flow.js, priceGate): what an item costs before it goes into the cart.
    addAsk: (many) => (many ? 'Shall I add them to your cart?' : 'Shall I add it to your cart?'),
    addYesButton: 'Yes, add it',
    addNoButton: 'No, thanks',
    notAddedOk: 'Okay, I have not added it. Anything else?',
    anythingElse: 'Anything else, or shall I complete your order?',
    // "What is my total": the system's own sum, with the delivery fee of the customer's area.
    totalText: (parts) => `Your total:\n${totalLines('en', parts)}`,
    totalNeedsArea: (cart) => `${cart}\n\nThe delivery fee depends on your area. Which area are you in? Then I will give you the full total with delivery.`,
    totalNeedsBlock: (cart, area) => `${cart}\n\nIn ${area} the delivery fee depends on the block. Which block are you in? Then I will give you the full total with delivery.`,
    totalNeedsType: (cart) => `${cart}\n\nIs it for delivery or pickup? For delivery, the fee of your area is added to the total.`,
    // Opening hours (flow.js, closedState): said before the order is taken, with the offer to send it at opening.
    closedNow: (opens, offer = true) => `We are closed right now${opens ? ` and open again ${opens}` : ''}.${opens && offer ? ' I can keep your order and send it to you to confirm as soon as we open. You can also tell me a time you want it.' : ''}`,
    scheduleOffer: (opens) => `I can keep your order and send it to you to confirm as soon as we open (${opens}). You can also tell me a time you want it.`,
    scheduleButton: 'Send at opening',
    scheduleNoButton: 'No, thanks',
    scheduled: (opens) => `Done: your order is kept, and I will send it to you to confirm ${opens}. Nothing is placed before you confirm.`,
    scheduleDeclined: 'Okay. Your cart is kept: you can order any time we are open.',
    scheduleOpenNow: 'We are open now, so you can order right away.',
    scheduledReady: 'We are open now! Here is the order you asked me to keep:',
    requestedNoted: (when) => `Noted: you want it ${when}. It will be on your order summary and sent to the kitchen with the order.`,
    requestedClosed: (time, opens) => `We are closed at ${time}${opens ? `; we open ${opens}` : ''}. Please choose a time when we are open.`,
    requestedCleared: 'Okay, as soon as possible then.',
    requestedPassed: 'The time you asked for has passed, so the order is for as soon as possible now.',
    complaintAlready: (ref) => `Your complaint is already with our team under reference ${ref}. If something else went wrong, tell me what happened.`,
    // One ticket per problem: more about the same one goes into it (flow.js, logComplaint).
    complaintAdded: (ref) => `I've added this to your complaint ${ref}, so our team sees it all together.`,
    complaintAddAsk: (ref) => `Your complaint ${ref} is already with our team. Tell me what you want to add and I will put it in the same complaint.`,
    complaintLive: (n) => `Your order ${n} is not delivered yet, so I've alerted our team right away.`,
    // "Cancel my order" (flow.js, cancelOrderReply): only the website cancels, and only an order not paid yet.
    hoursAre: (hours) => `Our working hours: ${hours}.`,
    cancelAsk: (n) => `Do you want to cancel order ${n}?`,
    cancelYesButton: 'Yes, cancel it',
    cancelNoButton: 'No, keep it',
    cancelDone: (n) => `Order ${n} is cancelled. Please don't use its old payment link. If you already paid by mistake, our team will refund you.`,
    cancelKept: (n) => `Okay, order ${n} stays as it is.`,
    cancelAlready: (n) => `Order ${n} is already cancelled.`,
    cancelPaid: (n) => `Order ${n} is already paid, so I did not cancel it.`,
    cancelPaidLate: (n) => `Order ${n} is cancelled, but a payment for it reached us, so our team needs to sort out the refund.`,
    cancelInKitchen: (n) => `Order ${n} is already with the kitchen, so I cannot cancel it here.`,
    cancelNotHere: (n) => `I cannot cancel order ${n} here.`,
    cancelFailed: (n) => `I could not cancel order ${n} just now, so our team will check it.`,
    cancelNoOrder: 'I cannot find an order of yours to cancel. If you mean the items in your cart, say "clear my cart".',
    kitchenCancel: (phone, n, why, inChat = false) => `URGENT: customer ${phone} wants to cancel order ${n}, not done by the bot: ${why}.${inChat ? ' Reply in the dashboard Inbox.' : ' Please contact them.'}`,
    // "Order again" (flow.js, orderAgainReply): the last order rebuilt from today's menu, never placed without a yes.
    againRow: (n) => ({ id: 'menu:again', title: 'Order again', description: n ? `Repeat your last order ${n}` : 'Repeat your last order' }),
    noPastOrder: (n = null) =>
      n ? `I don't have the items of your last order ${n} saved, so I can't repeat it. Here is our menu:` : "I can't find a past order from this number to repeat. Here is our menu:",
    againNothingLeft: (n, names) => `None of the items from your last order ${n} can be ordered right now (${names.join(', ')}). Here is our menu:`,
    againIntro: (n) => `Here is your last order ${n} again, at today's prices. Nothing is placed until you confirm, and you can still change or cancel it.`,
    againSoldOut: (names) => `Sold out right now, so left out: ${names.join(', ')}.`,
    againGone: (names) => `No longer on our menu, so left out: ${names.join(', ')}.`,
    againNeedChoice: (names) => `Left out because the option you had is no longer offered: ${names.join(', ')}. Tell me which option you'd like if you want it.`,
    againOptionsGone: (pairs) => `No longer offered, so taken off: ${pairs.map(([item, options]) => `${options.join(', ')} on ${item}`).join('; ')}.`,
    againSameAddress: (address, pin = false) => `Last time it went to: ${address}${pin ? ' (with your map pin)' : ''}.\nDeliver to the same address?`,
    againSameBranch: (name) => `Last time you picked it up from our ${name} branch.\nPick it up there again?`,
    againSameAddressButton: 'Same address',
    againOtherAddressButton: 'Another address',
    againPickupButton: 'Pickup instead',
    againSameBranchButton: 'Same branch',
    againOtherBranchButton: 'Another branch',
    againDeliveryButton: 'Delivery instead',
    notAdded: (items, many = false) => `I did not add ${items} to your cart, because I am not sure you asked for ${many ? 'them' : 'it'}. Reply "yes" if you want ${many ? 'them' : 'it'}.`,
    deliveryAreas: (groups) =>
      ['We deliver to these areas:', ...groups.map(([branch, areas]) => `${branch ? `*From our ${branch} branch*\n` : ''}${areas.join(', ')}`), 'Send me your area and I will tell you the delivery fee.'].join('\n\n'),
    // "Talk to our team". With the dashboard's inbox on, staff answer in this chat (the restaurant's phone is this
    // WhatsApp number, so a call to it does not reach anyone). `back`: when the team is next at work, outside its hours.
    handoffInChat: (back = null) =>
      `I've passed your chat to our team, someone will reply here in this chat.${back ? ` Our team is not available right now: they are back ${back} and will reply then.` : ''}`,
    // Asked again while the team already has the chat: not the same text twice.
    handoffAgain: (back = null, inChat = true, contact = null) =>
      `Our team has already been told and is coming to help you.${inChat ? ' Someone will reply here in this chat.' : contact ? ` For a faster answer you can call us on ${contact}.` : ''}${back ? ` They are back ${back}.` : ''}`,
    // Without the inbox: the restaurant's own phone, when it is not this WhatsApp number.
    callUs: (contact = null, back = null) =>
      `To talk to our team, please call the restaurant${contact ? ` on ${contact}` : ' directly'}. They will help you right away.${back ? ` Our team is back ${back}.` : ''}`,
    // Without the inbox and without another phone: only the team alert is left.
    handoffNoChannel: (alerted, back = null) =>
      alerted ? `I've passed your request to our team.${back ? ` They are back ${back}.` : ''}` : 'I could not reach our team just now. Please try again in a little while.',
    kitchenProblem: (n, phone) => `Customer ${phone} reports order ${n} NOT received / a problem. Please contact them.`,
    kitchenHuman: (phone, text, inChat = false) => `Customer ${phone} asked for a person: "${text}"${inChat ? '\nReply in the dashboard Inbox.' : ''}`,
    kitchenHumanAgain: (phone, inChat = false) => `Customer ${phone} is still waiting for a person.${inChat ? ' Reply in the dashboard Inbox.' : ''}`,
    kitchenFeedback: (n, rating, comment) => `Feedback for order ${n}: ${rating}/5${comment ? ` — "${comment}"` : ''}`,
  },
  ar: {
    reviewOrder: ({ cart, customer: c, orderType, pricing, promo = null, paymentMethod, onlineWays, paymentRefused, hasPin, branch, requested = null }) =>
      [
        'راجع طلبك لو سمحت:',
        cart,
        promoLine('ar', promo, pricing, orderType),
        orderType === 'PICKUP'
          ? branch
            ? `استلام من فرع ${branch.name} (يكون جاهز تقريباً بعد ${branch.prep} دقيقة من التأكيد)`
            : 'استلام من المطعم'
          : `${feeLine('ar', promo, pricing)}\nالتوصيل إلى: ${addressLine(c, 'ar')}${hasPin ? (c.block && c.building ? ' (وصلني الموقع على الخريطة)' : ' (السايق يمشي على موقعك بالخريطة)') : ''}`,
        ...chargeLines('ar', pricing),
        requested ? `الوقت المطلوب: ${requested}` : null,
        c.notes ? WORDS.ar.notes(c.notes) : null,
        paymentLine('ar', paymentMethod, orderType, paymentRefused, onlineWays),
        WORDS.ar.total(pricing.total),
        '',
        'اضغط "تأكيد الطلب" أو رد "إي"، أو قول لي شنو تبي تغيّر.',
      ]
        .filter((line) => line !== null)
        .join('\n'),
    promoAdded: (code, title) => `تم إضافة الكود ${code}${title ? ` (${title})` : ''}. بتشوفه في ملخص طلبك.`,
    promoInvalid: (code) => `نعتذر، الكود "${code}" مو صحيح أو منتهي.`,
    promoRemoved: 'تم حذف كود الخصم.',
    promoEnded: (code) => `الكود ${code} ما عاد صالح، فشلته من الطلب. هذا طلبك مرة ثانية:`,
    technicalProblem: 'نعتذر، صار خلل عندنا. أرسل رسالتك مرة ثانية بعد شوي لو سمحت.',
    interrupted: 'المعذرة، صار عندي إعادة تشغيل وأنا أقرأ رسالتك الأخيرة ويمكن ما وصلتني. أرسلها مرة ثانية لو سمحت.',
    cannotCheckNow: 'ما أقدر أوصل لنظام المطعم الحين عشان أتأكد من التوصيل والأسعار، فما أرسلت طلبك. سلتك محفوظة: اكتب "طلبي" بعد دقايق لو سمحت.',
    teamUnreachable: (contact = null) => `ما قدرت أوصل لفريقنا على الواتساب الحين. ${contact ? `اتصل علينا على ${contact} لو سمحت.` : 'تواصل مع المطعم مباشرة لو سمحت.'}`,
    confirmButton: 'تأكيد الطلب',
    changeButton: 'أبي أغيّر شي',
    confirmPrompt: 'تأكد الطلب؟',
    whatToChange: 'أكيد، شنو تبي تغيّر؟',
    unsupportedMessage: 'أقدر أقرأ الرسائل المكتوبة والصوتية والموقع على الخريطة. اكتب أو سجّل طلبك لو سمحت.',
    unclearVoice: 'عذراً، ما قدرت أفهم الرسالة الصوتية. ممكن تعيدها أو تكتب طلبك؟',
    voiceTooLong: 'الرسالة الصوتية طويلة علي. أرسل رسالة أقصر أو اكتب طلبك لو سمحت.',
    tooManyMessages: 'وصلتني رسائل كثيرة منك في وقت قصير، فبوقف شوي. جرّب مرة ثانية بعد شوي، أو اطلب من موقعنا.',
    aiUnavailable: 'مساعد الطلبات غير متاح للحظات — جرّب مرة ثانية بعد قليل.',
    closed: (hours) => `المطعم مغلق حالياً.${hours ? ` أوقات العمل: ${hours}.` : ''} تقدر تقول لي طلبك وأجهزه لك أول ما نفتح.`,
    minimumOrder: (min) => `الحد الأدنى للطلب ${money(min, 'ar')} — أضيف لك شي ثاني؟`,
    pinNeeds: (area, building) =>
      `مشكور، وصلني موقعك. ${area && building ? 'في أي منطقة، وشنو رقم البيت أو المبنى؟' : area ? 'في أي منطقة؟ (مثلاً الفنطاس أو السالمية)' : 'شنو رقم البيت أو المبنى؟'}`,
    areaCheck: (area) => `للتأكيد، منطقتك *${area}*؟`,
    areaYes: 'إي نعم',
    areaNo: 'لا، منطقة ثانية',
    deliveryTerms: (area, fee, min) =>
      `التوصيل إلى ${area}: ${fee === null ? 'رسوم التوصيل على حسب القطعة، أبينها لك أول ما تعطيني القطعة' : `رسوم التوصيل ${money(fee, 'ar')}`}${min > 0 ? `، والحد الأدنى للطلب ${money(min, 'ar')}` : ''}.`,
    orderPlaced: (number, total, items) =>
      `تم تأكيد الطلب ${number}.${items ? `\n${items}` : ''}\nالمجموع: ${money(total, 'ar')}. المطبخ استلم الطلب وبخبرك هنا بكل جديد.`,
    payNow: (number, total, link, items, ways) =>
      `تم حفظ الطلب ${number} — المجموع ${money(total, 'ar')}.${items ? `\n${items}` : ''}\nادفع بأمان عن طريق ${waysText('ar', ways)} من هنا:\n${link}\n\nيبدأ المطبخ فور استلام الدفع.`,
    welcome: 'هلا والله ومرحبا فيك في مدورة! 👋 تقدر تطلب بالكتابة أو برسالة صوتية. شنو تحب تسوي؟',
    menuPrompt: 'شلون أقدر أخدمك؟',
    menuButton: 'القائمة',
    menuTitle: 'مدورة',
    menuRows: [
      { id: 'menu:browse', title: 'تصفح المنيو', description: 'الأقسام والأصناف والأسعار' },
      { id: 'menu:pickup', title: 'فروع الاستلام', description: 'اطلب مسبقاً واستلم من أقرب فرع' },
      { id: 'menu:track', title: 'تتبع طلبي', description: 'حالة آخر طلب لك' },
      { id: 'menu:pay', title: 'رابط الدفع', description: 'ادفع طلبك أونلاين' },
      { id: 'menu:complaint', title: 'شكوى / مساعدة', description: 'بلّغ فريقنا عن أي مشكلة' },
      { id: 'menu:team', title: 'كلّم فريقنا', description: 'تواصل مع أحد الموظفين' },
    ],
    pickupIntro: 'اختر الفرع اللي تبي تستلم منه:',
    branchesButton: 'الفروع',
    pickupUnavailable: 'الاستلام من الفرع غير متاح حالياً، بس نقدر نوصل لك الطلب.',
    branchRow: (open, hours, prep) => `${open ? 'مفتوح الحين' : 'مسكّر الحين'}${hours && hours !== 'closed' ? ` · ${hours === '24h' ? '24 ساعة' : hours}` : ''} · جاهز خلال ~${prep} دقيقة`,
    branchChosen: ({ name, open, hours, opens, prep, details }) =>
      [
        `📍 فرع ${name}`,
        hours ? `اليوم: ${hours === '24h' ? 'مفتوح 24 ساعة' : hours === 'closed' ? 'مسكّر' : hours}` : null,
        open ? `مفتوح الحين — طلبك يكون جاهز تقريباً بعد ${prep} دقيقة من التأكيد.` : `مسكّر الحين${opens ? ` — يفتح الساعة ${opens}` : ''}. اختر فرع ثاني أو اطلب أول ما يفتح.`,
        details || null,
        '',
        `تم اختيار الاستلام من فرع ${name}. شنو تحب تطلب؟`,
      ]
        .filter((line) => line !== null)
        .join('\n'),
    browseButton: 'تصفح المنيو',
    changeBranchButton: 'غيّر الفرع',
    reviewButton: 'راجع طلبي',
    branchClosed: (name, opens) => `فرع ${name} مسكّر الحين${opens ? ` ويفتح الساعة ${opens}` : ''}. اختر فرع ثاني أو اطلب توصيل.`,
    areaNotCovered: (area, areas) =>
      areas.length <= 12
        ? `نعتذر، ما نوصل لـ ${area} للحين. نوصل لـ: ${areas.join('، ')}. وتقدر تستلم طلبك من أحد فروعنا.`
        : `نعتذر، ما نوصل لـ ${area} للحين. إذا مو هذا اسم المنطقة بالضبط، أرسله مرة ثانية (مثلاً "الجابرية" أو "صباح الأحمد"). وتقدر تستلم طلبك من أحد فروعنا.`,
    zoneBranchClosed: (area, opens) => `الفرع اللي يوصل لـ ${area} مسكّر الحين${opens ? ` ويفتح الساعة ${opens}` : ''}. تقدر تطلب أول ما يفتح.`,
    menuPageBody: 'تصفح المنيو كامل بالصور، أضف كل اللي تبيه بـ + / −، وبعدين اضغط "أرسل الطلب". طلبك يوصل لهالمحادثة على طول.',
    menuPageButton: 'افتح المنيو',
    flowHeader: 'منيو مدورة',
    flowBody: 'اضغط "افتح المنيو"، اختر الكمية لكل شي تبيه، وبعدين اضغط "أضف للطلب" — كل الطلب مرة وحدة.',
    flowButton: 'افتح المنيو',
    nothingPicked: 'ما اخترت أي كمية. اضغط "افتح المنيو" مرة ثانية واختر الكمية للأصناف اللي تبيها.',
    catalogHeader: 'منيو مدورة',
    catalogBody: 'تصفح المنيو، اضغط على الصنف عشان تضيفه للسلة، وبعدين أرسل السلة هني.',
    catalogFirst: 'اضغط على الصنف عشان تضيفه للسلة. الباقي في الرسالة اللي بعدها، وكله في نفس السلة.',
    catalogMore: 'ضيفها لنفس السلة، وبعدين أرسل السلة هني.',
    catalogWhole: 'المنيو كامل مع الصور 👇\nافتحه، ضيف اللي تبيه للسلة، وبعدين أرسل السلة هني.',
    cartUnavailable: 'نعتذر، الأصناف اللي في سلتك ما عادت متوفرة. اكتب "منيو" عشان تشوف المتوفر اليوم.',
    someUnavailable: 'بعض الأصناف في سلتك ما عادت متوفرة وتم استبعادها.',
    browseIntro: 'اختر القسم:',
    chatMenuTitle: '📋 *المنيو*',
    chatMenuHow: ([first, second]) =>
      `عشان تطلب، اكتب أو ارسل رسالة صوتية، مثلاً: «2 ${first}${second ? ` و1 ${second}` : ''}».\nأو اضغط *الأقسام* واختر اللي تبيه.`,
    categoriesButton: 'الأقسام',
    itemsIntro: (category) => `${category} — اضغط على الصنف اللي تبيه:`,
    itemsButton: 'الأصناف',
    moreItems: 'أصناف أكثر…',
    wantItem: (name) => `أبي ${name}`,
    onlinePaymentOff: 'الدفع الإلكتروني غير متاح حالياً — تقدر تدفع كاش أو بطاقة عند الاستلام.',
    noOrderToPay: 'ما عندك طلب ينتظر الدفع للحين. قول لي شنو تبي، وأول ما نأكد الطلب برسل لك الرابط بالمبلغ بالضبط.',
    complaintAsk: 'نعتذر منك على هالشي. وصف لي المشكلة (كتابة أو صوت) وبوصلها لفريقنا.',
    complaintSorry: 'نعتذر منك وايد على هالشي 🙏',
    complaintLogged: (ref, contact = null, alerted = true) =>
      alerted
        ? `تم تسجيل شكواك برقم ${ref}. فريقنا بيراجعها ويتواصل معك قريب.`
        : `تم تسجيل شكواك برقم ${ref}.${contact ? ` وعشان نخدمك أسرع اتصل علينا على ${contact}.` : ''}`,
    paymentReceived: (number) => `تم استلام الدفع للطلب ${number} — شكراً لك! المطبخ بدأ التجهيز.`,
    paymentFailed: (number) => `ما تم الدفع للطلب ${number} وما انخصم شي. تقدر تجرب الرابط مرة ثانية، أو اكتب "رابط" وأرسل لك رابط جديد.`,
    payLinkLater: (number) => `الطلب ${number} محجوز، بس ما قدرنا نجهز رابط الدفع الحين. الطلب مو مؤكد للحين وما انخصم شي. اكتب "رابط" بعد شوي وأحاول مرة ثانية.`,
    payLinkMissing: (number, contact = null) =>
      `وصلنا الطلب ${number}، بس ما قدرنا نجهز صفحة الدفع، فالطلب مو مؤكد وما انخصم شي.${contact ? ` اتصل علينا على ${contact} عشان نكمله.` : ' تواصل مع المطعم عشان نكمله لو سمحت.'}`,
    paymentPageDown: 'ما قدرنا نفتح صفحة الدفع الحين، فما تم تسجيل الطلب وما انخصم شي. هذا طلبك مرة ثانية، أكده بعد شوي:',
    reviewChanged: 'صار تغيير على طلبك من بعد الملخص (سعر أو رسوم أو صنف ما عاد متوفر)، فما تم تسجيله. هذا طلبك مثل ما هو الحين:',
    reviewOutdated: 'هالزر حق ملخص قديم. هذا طلبك مثل ما هو الحين:',
    totalChanged: (n, shown, real, contact) => `طلبك ${n} يحتاج مراجعة السعر. نظام المطعم حسبه ${money(real, 'ar')}، وفي ملخصك كان ${money(shown, 'ar')}. انتظر الفريق يراجع السعر قبل لا تدفع أو تطلب مرة ثانية.${contact ? ` تقدر تتصل علينا على ${contact}.` : ''}`,
    priceNotConfirmed: (contact = null) =>
      `نظام المطعم حسب الطلب بسعر غير اللي في الملخص، فما تم تسجيله وما انخصم شي. جرّب مرة ثانية بعد شوي.${contact ? ` وتقدر تتصل علينا على ${contact}.` : ''}`,
    orderPendingCheck: (contact = null) =>
      `للحين أتأكد إذا طلبك الأول وصل، فما أقدر أسجل طلب ثاني الحين. برد عليك هنا أول ما أعرف.${contact ? ` وتقدر تتصل علينا على ${contact}.` : ''}`,
    orderDidNotGoThrough: 'طلبك الأول ما وصل وما انخصم شي. الأصناف باقية في سلتك: اكتب "طلبي" عشان تشوفه مرة ثانية.',
    unpaidCancelled: (number) => `ما تم الدفع للطلب ${number}، فتم إلغاؤه وما انخصم شي. أرسل لي طلبك مرة ثانية متى ما تبي.`,
    noPaymentNow: 'ما نقدر نستلم الدفع عن طريق واتساب حالياً، فما أقدر أسجل الطلب هنا. تقدر تطلب من موقعنا، أو جرّب بعد شوي.',
    orderFailed: 'صار خطأ أثناء تسجيل الطلب. ما تم خصم شي — جرّب مرة ثانية بعد قليل.',
    orderUnsure: (contact) =>
      `نظام المطعم تأخر بالرد، فما أقدر أعرف للحين إذا طلبك وصل. لا ترسله مرة ثانية لو سمحت: قاعد أتأكد وبرد عليك هنا أول ما أعرف.${contact ? ` وتقدر تتصل علينا على ${contact}.` : ''}`,
    statusUnavailable: 'ما أقدر أوصل لنظام الطلبات الحين. اسألني مرة ثانية بعد شوي لو سمحت.',
    status: {
      CONFIRMED: (n) => `المطبخ أكد الطلب ${n}.`,
      PREPARING: (n) => `الطلب ${n} قيد التجهيز.`,
      READY: (n, type, branch) =>
        type === 'PICKUP' ? `الطلب ${n} جاهز للاستلام${branch ? ` من فرع ${branch}` : ''}!` : `الطلب ${n} جاهز وفي الطريق إليك.`,
      OUT_FOR_DELIVERY: (n) => `طلبك ${n} طلع للتوصيل 🛵`,
      REACHED: (n) => `المندوب وصل عند موقعك بالطلب ${n}.`,
      DELIVERED: (n) => `تم توصيل الطلب ${n}.`,
      CANCELLED: (n) => `تم إلغاء الطلب ${n}. تواصل معنا إذا كان هذا خطأ.`,
    },
    statusLabel: {
      AWAITING_PAYMENT: 'ينتظر الدفع',
      PENDING: 'مستلم وينتظر المطبخ',
      CONFIRMED: 'مؤكد',
      PREPARING: 'قيد التجهيز',
      READY: 'جاهز',
      OUT_FOR_DELIVERY: 'طالع للتوصيل',
      REACHED: 'المندوب وصل',
      DELIVERED: 'تم التوصيل',
      CANCELLED: 'ملغي',
    },
    askReceipt: (n) => `هل استلمت الطلب ${n} بحالة جيدة؟`,
    received: 'نعم، استلمت',
    notReceived: 'ليس بعد',
    receiptThanks: 'ممتاز، بالعافية!',
    receiptProblem: (contact = null, alerted = true) =>
      alerted
        ? 'نعتذر منك. بلّغت المطعم وبيتواصلون معك فوراً.'
        : contact
          ? `نعتذر منك. اتصل علينا على ${contact} عشان نحل الموضوع على طول.`
          : 'نعتذر منك. تواصل مع المطعم لو سمحت عشان نحل الموضوع.',
    askRating: 'كيف كانت التجربة؟ قيّمنا من 1 إلى 5.',
    invalidRating: 'رد برقم من 1 إلى 5 لو سمحت.',
    askComments: 'شكراً! أي ملاحظات على الأكل أو التوصيل أو الخدمة؟ رد "لا" للتخطي.',
    feedbackThanks: 'شكراً على ملاحظاتك — توصل للفريق مباشرة. نشوفك المرة الجاية!',
    lastOrderStatus: (n, status) => `آخر طلب لك ${n} حالته الآن: ${dictionary.ar.statusLabel[status] || status}.`,
    awaitingPayment: (n, total, link, ways) =>
      `آخر طلب لك ${n} حالته الآن: ينتظر الدفع. المطبخ يبدأ أول ما يتم الدفع.${link ? `\nادفع${Number.isFinite(total) ? ` ${money(total, 'ar')}` : ''} بأمان عن طريق ${waysText('ar', ways)} من هني:\n${link}` : ''}`,
    noOrders: (contact = null) => `ما لقيت طلب قريب من هالرقم.${contact ? ` إذا طلبت قبل، اتصل علينا على ${contact} وتأكد من طلبك.` : ' إذا طلبت قبل، تأكد من المطعم لو سمحت.'}`,
    cartCleared: 'السلة فاضية الحين. شنو تبي تطلب؟',
    cartIntro: 'هذي سلتك:',
    cartEmpty: 'سلتك فاضية. شنو تحب تطلب؟',
    addAsk: (many) => (many ? 'أضيفهم لسلتك؟' : 'أضيفه لسلتك؟'),
    addYesButton: 'إي، ضيفه',
    addNoButton: 'لا، شكراً',
    notAddedOk: 'تمام، ما ضفته. تبي شي ثاني؟',
    anythingElse: 'تبي شي ثاني ولا أكمل لك الطلب؟',
    totalText: (parts) => `حسابك:\n${totalLines('ar', parts)}`,
    totalNeedsArea: (cart) => `${cart}\n\nرسوم التوصيل تعتمد على منطقتك. بأي منطقة أنت؟ وأقول لك الحساب كامل مع التوصيل.`,
    totalNeedsBlock: (cart, area) => `${cart}\n\nفي ${area} رسوم التوصيل تعتمد على القطعة. أي قطعة؟ وأقول لك الحساب كامل مع التوصيل.`,
    totalNeedsType: (cart) => `${cart}\n\nتبيه توصيل ولا استلام من الفرع؟ للتوصيل تنضاف رسوم منطقتك على الحساب.`,
    closedNow: (opens, offer = true) => `إحنا مسكرين الحين${opens ? ` ونفتح ${opens}` : ''}.${opens && offer ? ' أقدر أحفظ لك طلبك وأرسله لك تأكده أول ما نفتح. وتقدر تقول لي الوقت اللي تبيه فيه.' : ''}`,
    scheduleOffer: (opens) => `أقدر أحفظ لك طلبك وأرسله لك تأكده أول ما نفتح (${opens}). وتقدر تقول لي الوقت اللي تبيه فيه.`,
    scheduleButton: 'أرسله أول ما تفتحون',
    scheduleNoButton: 'لا، شكراً',
    scheduled: (opens) => `تم: حفظت طلبك، وبرسله لك تأكده ${opens}. ما راح ينرسل الطلب قبل ما تأكده.`,
    scheduleDeclined: 'تمام. سلتك محفوظة: تقدر تطلب أي وقت وإحنا فاتحين.',
    scheduleOpenNow: 'إحنا فاتحين الحين، تقدر تطلب على طول.',
    scheduledReady: 'فتحنا! هذا الطلب اللي طلبت مني أحفظه:',
    requestedNoted: (when) => `تم: تبيه ${when}. بيكون بملخص طلبك وينرسل للمطبخ مع الطلب.`,
    requestedClosed: (time, opens) => `إحنا مسكرين الساعة ${time}${opens ? `، ونفتح ${opens}` : ''}. اختر وقت وإحنا فاتحين لو سمحت.`,
    requestedCleared: 'تمام، بأسرع وقت عيل.',
    requestedPassed: 'الوقت اللي طلبته راح، فالطلب الحين بأسرع وقت.',
    complaintAlready: (ref) => `شكواك عند فريقنا برقم ${ref}. إذا صار شي ثاني قول لي شنو صار.`,
    complaintAdded: (ref) => `ضفت هالكلام على شكواك رقم ${ref}، عشان فريقنا يشوفها كلها مع بعض.`,
    complaintAddAsk: (ref) => `شكواك رقم ${ref} عند فريقنا. قول لي شنو تبي تضيف وبحطه على نفس الشكوى.`,
    complaintLive: (n) => `طلبك ${n} للحين ما توصل، فبلغت فريقنا على طول.`,
    hoursAre: (hours) => `أوقات الدوام: ${hours}.`,
    cancelAsk: (n) => `تبي تلغي الطلب ${n}؟`,
    cancelYesButton: 'إي، ألغه',
    cancelNoButton: 'لا، خله',
    cancelDone: (n) => `الطلب ${n} انلغى. لا تستخدم رابط الدفع القديم لو سمحت. إذا دفعت بالغلط، فريقنا بيرجع لك المبلغ.`,
    cancelKept: (n) => `تمام، الطلب ${n} باقي مثل ما هو.`,
    cancelAlready: (n) => `الطلب ${n} ملغي من قبل.`,
    cancelPaid: (n) => `الطلب ${n} مدفوع، فما لغيته.`,
    cancelPaidLate: (n) => `الطلب ${n} ملغي، بس وصلنا دفع له، ففريقنا لازم يرتب استرجاع المبلغ.`,
    cancelInKitchen: (n) => `الطلب ${n} صار عند المطبخ، فما أقدر ألغيه من هني.`,
    cancelNotHere: (n) => `ما أقدر ألغي الطلب ${n} من هني.`,
    cancelFailed: (n) => `ما قدرت ألغي الطلب ${n} الحين، ففريقنا بيشيك عليه.`,
    cancelNoOrder: 'ما لقيت لك طلب ألغيه. إذا تقصد الأغراض اللي بالسلة، قول "فضي السلة".',
    againRow: (n) => ({ id: 'menu:again', title: 'اطلب نفس الطلب', description: n ? `كرر آخر طلب لك ${n}` : 'كرر آخر طلب لك' }),
    noPastOrder: (n = null) =>
      n ? `ما عندي أصناف آخر طلب لك ${n} محفوظة، فما أقدر أكرره. هذا المنيو:` : 'ما لقيت طلب سابق من هالرقم عشان أكرره. هذا المنيو:',
    againNothingLeft: (n, names) => `ولا صنف من آخر طلب لك ${n} متوفر الحين (${names.join('، ')}). هذا المنيو:`,
    againIntro: (n) => `هذا آخر طلب لك ${n} مرة ثانية، بأسعار اليوم. ما راح ينرسل الطلب إلا بعد ما تأكده، وتقدر تغيّره أو تلغيه.`,
    againSoldOut: (names) => `خالص الحين، وما حطيته بالطلب: ${names.join('، ')}.`,
    againGone: (names) => `ما عاد موجود بالمنيو، وما حطيته بالطلب: ${names.join('، ')}.`,
    againNeedChoice: (names) => `ما حطيته بالطلب لأن الخيار اللي اخترته ما عاد متوفر: ${names.join('، ')}. قول لي أي خيار تبي إذا تبيه.`,
    againOptionsGone: (pairs) => `هالإضافات ما عادت متوفرة وشلتها: ${pairs.map(([item, options]) => `${options.join('، ')} من ${item}`).join('؛ ')}.`,
    againSameAddress: (address, pin = false) => `المرة الماضية وصلناه على: ${address}${pin ? ' (مع موقعك على الخريطة)' : ''}.\nنوصله على نفس العنوان؟`,
    againSameBranch: (name) => `المرة الماضية استلمته من فرع ${name}.\nتستلمه من نفس الفرع؟`,
    againSameAddressButton: 'نفس العنوان',
    againOtherAddressButton: 'عنوان ثاني',
    againPickupButton: 'استلام من الفرع',
    againSameBranchButton: 'نفس الفرع',
    againOtherBranchButton: 'فرع ثاني',
    againDeliveryButton: 'أبي توصيل',
    notAdded: (items, many = false) => `ما ضفت ${items} للسلة، لأني مو متأكد إنك ${many ? 'طلبتهم' : 'طلبته'}. رد "إي" إذا ${many ? 'تبيهم' : 'تبيه'}.`,
    deliveryAreas: (groups) =>
      ['نوصل لهالمناطق:', ...groups.map(([branch, areas]) => `${branch ? `*من فرع ${branch}*\n` : ''}${areas.join('، ')}`), 'اكتب لي منطقتك وأقول لك رسوم التوصيل.'].join('\n\n'),
    handoffInChat: (back = null) =>
      `حوّلت محادثتك لفريقنا، وواحد منهم بيرد عليك هني في نفس المحادثة.${back ? ` الفريق مو متواجد الحين، ويرجع ${back} وبيرد عليك وقتها.` : ''}`,
    handoffAgain: (back = null, inChat = true, contact = null) =>
      `فريقنا وصله طلبك وجايين يساعدونك.${inChat ? ' بيردون عليك هني في نفس المحادثة.' : contact ? ` وإذا تبي رد أسرع اتصل علينا على ${contact}.` : ''}${back ? ` الفريق يرجع ${back}.` : ''}`,
    callUs: (contact = null, back = null) =>
      `للتواصل مع فريقنا، اتصل على المطعم${contact ? ` على ${contact}` : ' مباشرة'} وبيساعدونك على طول.${back ? ` الفريق يرجع ${back}.` : ''}`,
    handoffNoChannel: (alerted, back = null) =>
      alerted ? `بلّغت فريقنا بطلبك.${back ? ` الفريق يرجع ${back}.` : ''}` : 'ما قدرت أوصل لفريقنا الحين. جرّب مرة ثانية بعد شوي لو سمحت.',
    kitchenProblem: (n, phone) => `العميل ${phone} يبلغ أن الطلب ${n} لم يُستلم / فيه مشكلة. الرجاء التواصل معه.`,
    kitchenHuman: (phone, text, inChat = false) => `العميل ${phone} يطلب التحدث مع شخص: "${text}"${inChat ? '\nرد عليه من صندوق الرسائل في لوحة التحكم.' : ''}`,
    kitchenHumanAgain: (phone, inChat = false) => `العميل ${phone} لا يزال ينتظر شخصاً.${inChat ? ' رد عليه من صندوق الرسائل في لوحة التحكم.' : ''}`,
    kitchenFeedback: (n, rating, comment) => `تقييم الطلب ${n}: ${rating}/5${comment ? ` — "${comment}"` : ''}`,
  },
};

export const t = (lang) => dictionary[lang === 'ar' ? 'ar' : 'en'];
