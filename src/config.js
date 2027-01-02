import dotenv from 'dotenv';
import path from 'path';

dotenv.config();

const bool = (value, fallback) => (value === undefined || value === '' ? fallback : value === 'true');

export const config = {
  port: Number(process.env.PORT || 4100),
  publicUrl: (process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 4100}`).replace(/\/$/, ''),
  adminToken: process.env.ADMIN_TOKEN || '',
  // The web menu page (photos + cart) sent as a link in the chat. Needs an https PUBLIC_URL.
  menuPage: {
    enabled: process.env.MENU_PAGE !== 'false',
    secret: process.env.MENU_LINK_SECRET || '',
  },
  // Promo codes from the website's offers: applied when a customer gives one. false turns them off on WhatsApp.
  promoCodes: process.env.PROMO_CODES !== 'false',
  // Corrections to where the pickup branches are: "Branch name=lat,lng" or "Branch name=https://…", "|" between them.
  branchLocations: process.env.BRANCH_LOCATIONS || '',
  // Menu items that are a second listing of another item: "copyId=dishId", "|" between them (see menuCopies.js).
  menuAliases: process.env.MENU_ALIASES || '',
  // Categories shown last on every WhatsApp menu, in this order, by website category id or slug (see menuOrder.js).
  // The rest keep the website's order. Set to "none" to keep the website's order exactly.
  menuLast:
    process.env.MENU_LAST_CATEGORIES ||
    '080f7eb5-7fc1-4345-a7bd-175655dc861b,drinks,c007cec4-3041-4d19-b47b-77923b715208,ice-cream-modawrah',
  // Categories not sold on WhatsApp at all, by website category id or slug: Ice Cream Modawrah, as the restaurant
  // asked. Set to "none" to show every category again. The website keeps selling them.
  menuHidden: process.env.MENU_HIDDEN_CATEGORIES || 'c007cec4-3041-4d19-b47b-77923b715208,ice-cream-modawrah',
  // A shared pin replaces the street and, where the fee allows it, the block. The house number stays required.
  pinReplacesAddress: process.env.PIN_REPLACES_ADDRESS !== 'false',
  // A new item goes into the cart only after its price was shown to the customer (flow.js, priceGate). "false" adds
  // at once, as before.
  // The client's choice (2026-12-24): a new item goes into the cart at once, its price said above the cart.
  priceBeforeAdd: process.env.PRICE_BEFORE_ADD === 'true',
  // Opening hours for a branch the website gives no weekly hours for, in Kuwait time, written like TEAM_HOURS
  // ("Sat-Thu 11:00-23:00, Fri 14:00-23:00"). Empty: such a branch counts as open.
  storeHours: process.env.STORE_HOURS || '',
  // "Cancel my order" from WhatsApp: the bot asks the website to cancel an order that is not paid yet
  // (POST /orders/:id/cancel-unpaid, with SUPPORT_INBOX_KEY). Off until the website has that endpoint: "true" turns
  // it on. Off, a request to cancel goes to the team as a "talk to our team" request.
  cancelUnpaid: process.env.CANCEL_UNPAID_ORDERS === 'true',
  // The day's report from the website (GET /reports/daily/text, with SUPPORT_INBOX_KEY), sent every night on
  // WhatsApp (src/dailyReport.js). Off while DAILY_REPORT_TO is empty.
  dailyReport: {
    // Who gets it: WhatsApp numbers with country code, "," between them (spaces inside a number are fine).
    to: (process.env.DAILY_REPORT_TO || '')
      .split(/[,;|\n]+/)
      .map((n) => n.replace(/\D/g, '').replace(/^00/, ''))
      .filter(Boolean),
    // When, in Kuwait time (HH:MM). Before 06:00 it is the report of the day that just ended.
    time: process.env.DAILY_REPORT_TIME || '23:30',
    lang: process.env.DAILY_REPORT_LANG === 'ar' ? 'ar' : 'en',
    // An approved Meta message template, for a number that has not written to the bot in the last 24 hours (when
    // WhatsApp allows no plain message). Its body takes 2 values: {{1}} the date, {{2}} the report on one line.
    template: process.env.DAILY_REPORT_TEMPLATE || '',
    // The template's language code exactly as approved in Meta ("en", "en_US", "ar"). Empty: DAILY_REPORT_LANG.
    templateLang: process.env.DAILY_REPORT_TEMPLATE_LANG || '',
  },
  // A server key for Google's Geocoding API: the area and street are then read from a shared pin (src/places.js).
  googleMapsKey: process.env.GOOGLE_MAPS_API_KEY || '',
  dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : null,
  // Without DATA_DIR, conversations, checkouts, payments being waited on and queued messages are lost on a restart:
  // /ready says not ready, unless this is set for a local or test run where that does not matter.
  allowVolatileStorage: process.env.ALLOW_VOLATILE_STORAGE === 'true',
  mdawra: {
    apiUrl: (process.env.MDAWRA_API_URL || 'http://localhost:4000/api').replace(/\/$/, ''),
    tenant: process.env.MDAWRA_TENANT || 'mdawra',
    cacheSeconds: Number(process.env.MENU_CACHE_SECONDS || 120),
    // While the website does not answer, the last copy of the menu, settings, branches, areas and codes is used,
    // but only this long after it was read. Older than that, it is treated as not available.
    staleSeconds: Number(process.env.MENU_STALE_SECONDS || 900),
    // true only once the website answers a repeated Idempotency-Key with the first order instead of making a
    // second one (it does not today): an order whose outcome is unknown is then sent again with the same key.
    idempotentOrders: process.env.MDAWRA_IDEMPOTENT_ORDERS === 'true',
  },
  checkout: {
    // How long an order summary can be confirmed; after that it is shown again with current prices.
    reviewTtlMinutes: Number(process.env.REVIEW_TTL_MINUTES || 30),
  },
  inbound: {
    // After a restart, a message that was waiting is still answered if it is at most this old; an older one is
    // not (an answer that late would only confuse), and the customer is asked to send it again.
    replayMinutes: Number(process.env.INBOUND_REPLAY_MINUTES || 15),
  },
  whatsapp: {
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v21.0',
    token: process.env.WHATSAPP_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || '',
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
    sessionTtlMinutes: Number(process.env.SESSION_TTL_MINUTES || 120),
    // Meta Commerce catalogue linked to the WhatsApp number; when set, "menu" opens it with photos and a cart.
    catalogId: process.env.WHATSAPP_CATALOG_ID || '',
    // Token with catalog_management for uploading the menu (defaults to WHATSAPP_TOKEN).
    catalogToken: process.env.WHATSAPP_CATALOG_TOKEN || '',
    catalogSiteUrl: process.env.CATALOG_SITE_URL || '',
    // A menu over 30 items: "1" sends one "View catalog" button (WhatsApp picks the item order there) instead of
    // product messages in the website's order.
    catalogButton: ['1', 'true', 'yes'].includes(String(process.env.WHATSAPP_CATALOG_BUTTON || '').trim().toLowerCase()),
    // Published WhatsApp Flow with the menu as a multi-item order form (npm run flow:sync prints it).
    orderFlowId: process.env.WHATSAPP_ORDER_FLOW_ID || '',
    // "draft" sends an unpublished form, for testing until Meta allows publishing (verified business / real number).
    orderFlowMode: process.env.WHATSAPP_ORDER_FLOW_MODE === 'draft' ? 'draft' : 'published',
    // WhatsApp Business Account that owns the Flow.
    wabaId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '',
  },
  payment: {
    provider: (process.env.PAYMENT_PROVIDER || 'none').toLowerCase(),
    myfatoorah: {
      apiKey: process.env.MYFATOORAH_API_KEY || '',
      baseUrl: (process.env.MYFATOORAH_BASE_URL || 'https://apitest.myfatoorah.com').replace(/\/$/, ''),
      currency: process.env.MYFATOORAH_CURRENCY || 'KWD',
    },
  },
  support: {
    // The dashboard's support inbox: the key shared with the website (its WHATSAPP_BOT_KEY). Empty: off.
    key: process.env.SUPPORT_INBOX_KEY || '',
    // After a staff answer from the inbox, the bot stays quiet for that customer this long (or until handed back).
    holdMinutes: Number(process.env.SUPPORT_HOLD_MINUTES || 30),
    // When the team answers chats, in Kuwait time, e.g. "Sat-Thu 10:00-23:00, Fri 14:00-23:00" (teamHours.js).
    // Outside them, "talk to our team" says when someone will reply. Empty: the team is taken to be always there.
    teamHours: process.env.TEAM_HOURS || '',
  },
  kitchen: {
    // WhatsApp number (digits only, with country code) that receives a copy of every new order.
    whatsappNumber: process.env.KITCHEN_WHATSAPP_NUMBER || '',
    pollSeconds: Number(process.env.ORDER_POLL_SECONDS || 30),
    // After this long an unpaid online order is treated as abandoned and stops being tracked.
    paymentTimeoutMinutes: Number(process.env.PAYMENT_TIMEOUT_MINUTES || 60),
  },
  complaints: {
    // WhatsApp number (digits only, with country code) for the alerts that need a person for the customer:
    // complaints (urgent ones and more about one too), "talk to our team", a cancel the bot cannot do and "order not
    // received". Empty: those go to KITCHEN_WHATSAPP_NUMBER, as before. Everything else stays on the kitchen number.
    whatsappNumber: process.env.COMPLAINTS_WHATSAPP_NUMBER || '',
  },
  openai: {
    apiKey: process.env.OPENAI_API_KEY || '',
    baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
    // gpt-4.1: on the live menu gpt-4o-mini asked for sauces an item does not have and sometimes did not add the item.
    chatModel: process.env.CHAT_MODEL || 'gpt-4.1',
    transcribeModel: process.env.TRANSCRIBE_MODEL || 'gpt-4o-mini-transcribe',
    ttsModel: process.env.TTS_MODEL || 'gpt-4o-mini-tts',
    ttsVoice: process.env.TTS_VOICE || 'alloy',
    // Off by default: the restaurant prefers text replies; voice notes are still understood.
    voiceReplies: bool(process.env.VOICE_REPLIES, false),
    historyLimit: Number(process.env.HISTORY_LIMIT || 16),
  },
  // Every message can cost an OpenAI transcription and a chat call: these keep a stuck client or a flood from one
  // number from running up the bill. A whole order is usually 10–25 messages, so 60 an hour never stops a customer.
  limits: {
    messagesPerHour: Number(process.env.MESSAGES_PER_HOUR || 60),
    // WhatsApp voice notes are about 2 KB a second: 1 MB is some eight minutes, far longer than any order.
    maxVoiceBytes: Number(process.env.MAX_VOICE_KB || 1024) * 1024,
  },
};

export const isWhatsappConfigured = () => Boolean(config.whatsapp.token && config.whatsapp.phoneNumberId);
export const isOpenAiConfigured = () => Boolean(config.openai.apiKey);
