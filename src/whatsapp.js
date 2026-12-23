import crypto from 'crypto';
import { config, isWhatsappConfigured } from './config.js';
import * as support from './support.js';
import { rtl } from './rtl.js';

const graphBase = () => `https://graph.facebook.com/${config.whatsapp.apiVersion}`;
const auth = () => ({ Authorization: `Bearer ${config.whatsapp.token}` });
// No call to Meta may hang: a customer's messages wait for one another, so a stuck request would freeze their chat.
const within = (seconds = 30) => AbortSignal.timeout(seconds * 1000);

export const truncate = (value, max) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const send = async (payload, options = {}) => {
  if (!isWhatsappConfigured()) {
    console.warn('[whatsapp] not configured — message not delivered');
    return { skipped: true };
  }
  const response = await fetch(`${graphBase()}/${config.whatsapp.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { ...auth(), 'Content-Type': 'application/json' },
    signal: within(),
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...payload }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body?.error?.message || `WhatsApp send failed with status ${response.status}`);
    // Meta's error code, e.g. 131047: the customer last wrote more than 24 hours ago.
    error.code = body?.error?.code ?? null;
    throw error;
  }
  // A copy for the dashboard's support inbox (off unless set up).
  const messageId = body?.messages?.[0]?.id;
  if (messageId && options.inbox !== false) support.noteSent(payload, messageId, options);
  return body;
};

/**
 * `author`: a staff member answering from the dashboard's inbox (the inbox shows who wrote it). `inbox: false`
 * keeps the message out of the inbox (the owner's daily report: its sales figures are not for every staff member).
 */
export const sendText = (to, text, { author = null, inbox = true } = {}) =>
  send({ to, type: 'text', text: { body: truncate(rtl(text), 4096), preview_url: false } }, { author, inbox });

/**
 * An approved message template ({ name, language, params }): the only message WhatsApp delivers to a number that
 * has not written in the last 24 hours. `params` fill the body's {{1}}, {{2}}… in order. Never copied to the inbox.
 */
export const sendTemplate = (to, { name, language, params = [] }) =>
  send(
    {
      to,
      type: 'template',
      template: {
        name,
        language: { code: language },
        ...(params.length ? { components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: rtl(String(text)) })) }] } : {}),
      },
    },
    { inbox: false },
  );

/** Up to 3 quick-reply buttons; titles are capped at 20 characters by WhatsApp. */
export const sendButtons = (to, text, buttons) =>
  send({
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: truncate(rtl(text), 1024) },
      action: {
        buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: truncate(b.title, 20) } })),
      },
    },
  });

export const sendAudio = (to, mediaId) => send({ to, type: 'audio', audio: { id: mediaId } });

/**
 * A tappable list menu: one button that opens up to 10 rows in total across its
 * sections. WhatsApp caps titles at 24 characters and descriptions at 72.
 */
export const sendList = (to, text, buttonText, sections) =>
  send({
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: truncate(rtl(text), 1024) },
      action: {
        button: truncate(buttonText, 20),
        sections: sections.map((section) => ({
          title: truncate(section.title, 24),
          rows: section.rows.map((row) => ({
            id: truncate(row.id, 200),
            title: truncate(row.title, 24),
            ...(row.description ? { description: truncate(rtl(row.description), 72) } : {}),
          })),
        })),
      },
    },
  });

/**
 * A multi-product message from the catalogue: photos, names and prices grouped
 * in sections, with WhatsApp's own cart (max 30 products, 10 sections).
 */
export const sendProductList = (to, { catalogId, header, body, sections }) =>
  send({
    to,
    type: 'interactive',
    interactive: {
      type: 'product_list',
      header: { type: 'text', text: truncate(header, 60) },
      body: { text: truncate(rtl(body), 1024) },
      action: {
        catalog_id: catalogId,
        sections: sections.map((section) => ({
          title: truncate(section.title, 24),
          product_items: section.productIds.map((id) => ({ product_retailer_id: id })),
        })),
      },
    },
  });

/**
 * The whole catalogue behind one "View catalog" button: every item with its photo and WhatsApp's cart in one
 * place, however long the menu is (a product-list message stops at 30 items).
 */
export const sendCatalog = (to, { body, thumbnailId }) =>
  send({
    to,
    type: 'interactive',
    interactive: {
      type: 'catalog_message',
      body: { text: truncate(rtl(body), 1024) },
      action: { name: 'catalog_message', ...(thumbnailId ? { parameters: { thumbnail_product_retailer_id: thumbnailId } } : {}) },
    },
  });

/** A WhatsApp Flow message: a button that opens the form inside WhatsApp at its first screen. */
export const sendFlow = (to, { flowId, header, body, cta, screen, token, mode = 'published' }) =>
  send({
    to,
    type: 'interactive',
    interactive: {
      type: 'flow',
      header: { type: 'text', text: truncate(header, 60) },
      body: { text: truncate(rtl(body), 1024) },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          ...(mode === 'draft' ? { mode: 'draft' } : {}),
          flow_token: token,
          flow_id: flowId,
          flow_cta: truncate(cta, 20),
          flow_action: 'navigate',
          flow_action_payload: { screen },
        },
      },
    },
  });

/** A message with one button that opens a web link (the menu page). */
export const sendCtaUrl = (to, { body, button, url }) =>
  send({
    to,
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      body: { text: truncate(rtl(body), 1024) },
      action: { name: 'cta_url', parameters: { display_text: truncate(button, 20), url } },
    },
  });

let chatLinkCache = null;
let chatLinkRetryAt = 0;
/**
 * wa.me link back to this business number, for "Back to WhatsApp" buttons; null if unknown. Looked up once; a
 * lookup that fails is tried again after five minutes, so one slow answer from Meta does not lose the button for good.
 */
export const chatLink = async () => {
  if (chatLinkCache) return chatLinkCache;
  if (!isWhatsappConfigured() || Date.now() < chatLinkRetryAt) return null;
  try {
    const response = await fetch(`${graphBase()}/${config.whatsapp.phoneNumberId}?fields=display_phone_number`, { headers: auth(), signal: within(10) });
    const digits = String((await response.json()).display_phone_number || '').replace(/\D/g, '');
    if (digits) chatLinkCache = `https://wa.me/${digits}`;
  } catch {
    chatLinkCache = null;
  }
  if (!chatLinkCache) chatLinkRetryAt = Date.now() + 5 * 60_000;
  return chatLinkCache;
};

/**
 * The number this bot answers on, as Meta names it in every webhook. Known so a customer is never told to
 * "call us on" it without a word that a normal phone call is meant: tapped in WhatsApp, the number opens a
 * WhatsApp call to the bot itself.
 */
let ownDigits = '';
const digitsOf = (value) => String(value ?? '').replace(/\D/g, '');
export const noteOwnNumber = (displayNumber) => {
  if (digitsOf(displayNumber)) ownDigits = digitsOf(displayNumber);
};
/** With or without the country code: "22008080" is "+965 22008080". */
export const isOwnNumber = (phone) => {
  const digits = digitsOf(phone);
  return digits.length >= 7 && ownDigits.length >= 7 && (ownDigits.endsWith(digits) || digits.endsWith(ownDigits));
};

/** A map pin: WhatsApp shows the name and address and opens it in the phone's maps app. */
export const sendLocation = (to, { lat, lng, name, address }) =>
  send({ to, type: 'location', location: { latitude: lat, longitude: lng, name: truncate(name || '', 1000), address: truncate(address || '', 1000) } });

/** Sends a publicly reachable image (JPEG/PNG, max 5 MB) by link. */
export const sendImage = (to, link, caption) => send({ to, type: 'image', image: { link, caption: truncate(rtl(caption || ''), 1024) } });

export const markAsRead = async (messageId) => {
  if (!isWhatsappConfigured() || !messageId) return;
  await fetch(`${graphBase()}/${config.whatsapp.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { ...auth(), 'Content-Type': 'application/json' },
    signal: within(10),
    body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId }),
  }).catch((err) => console.error('[whatsapp] mark as read failed', err.message));
};

/** Uploads a binary and returns the media id needed to send it. */
export const uploadMedia = async (buffer, mimeType, filename = 'voice.ogg') => {
  if (!isWhatsappConfigured()) return null;
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([buffer], { type: mimeType }), filename);
  const response = await fetch(`${graphBase()}/${config.whatsapp.phoneNumberId}/media`, { method: 'POST', headers: auth(), body: form, signal: within(60) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message || `WhatsApp media upload failed with status ${response.status}`);
  return body.id;
};

/** Downloads a voice note within the configured byte cap, or returns `{ tooLarge: true }`. */
export const downloadMedia = async (mediaId) => {
  if (!isWhatsappConfigured() || !mediaId) return null;
  const meta = await fetch(`${graphBase()}/${mediaId}`, { headers: auth(), signal: within() });
  const info = await meta.json().catch(() => ({}));
  if (!meta.ok || !info.url) throw new Error(info?.error?.message || `WhatsApp media lookup failed with status ${meta.status}`);
  const limit = config.limits.maxVoiceBytes;
  if (Number(info.file_size) > limit) return { tooLarge: true };
  const file = await fetch(info.url, { headers: auth(), signal: within(60) });
  if (!file.ok) throw new Error(`WhatsApp media download failed with status ${file.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of file.body || []) {
    size += chunk.byteLength;
    if (size > limit) return { tooLarge: true };
    chunks.push(chunk);
  }
  return { buffer: Buffer.concat(chunks, size), mimeType: info.mime_type || 'audio/ogg' };
};

/**
 * Whether a webhook body was signed by Meta with the app secret. Without a secret nothing can be checked, so
 * nothing passes: the webhook answers 503 until WHATSAPP_APP_SECRET is set (see app.js).
 */
export const verifySignature = (rawBody, signatureHeader) => {
  if (!config.whatsapp.appSecret) return false;
  if (!signatureHeader || !rawBody) return false;
  const expected = `sha256=${crypto.createHmac('sha256', config.whatsapp.appSecret).update(rawBody).digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** Normalises one webhook message into `{ text, replyId, audioId }`; `{ ignore: true }` for what needs no answer. */
export const extractInput = (message) => {
  // An emoji reaction to one of our messages, or a notice from WhatsApp itself (the customer changed number): not a
  // message to answer. A 👍 on "order confirmed" used to get "I can read text messages, voice notes and location pins".
  if (message.type === 'reaction' || message.type === 'system') return { text: '', ignore: true };
  if (message.type === 'text') return { text: message.text?.body || '' };
  if (message.type === 'interactive') {
    // A completed Flow form: the answers arrive as a JSON string.
    if (message.interactive?.type === 'nfm_reply') {
      let response = {};
      try {
        response = JSON.parse(message.interactive.nfm_reply?.response_json || '{}');
      } catch {
        response = {};
      }
      return { text: '', flowReply: response };
    }
    const reply = message.interactive?.button_reply || message.interactive?.list_reply;
    if (reply) return { replyId: reply.id, text: reply.title || '' };
  }
  if (message.type === 'button') return { text: message.button?.text || '' };
  if (message.type === 'audio' && message.audio?.id) return { text: '', audioId: message.audio.id };
  // "Place order" from the WhatsApp cart.
  if (message.type === 'order' && message.order) {
    const products = (message.order.product_items || []).map((p) => ({ retailerId: p.product_retailer_id, quantity: Number(p.quantity), price: Number(p.item_price) }));
    return { text: message.order.text || '', cartOrder: products };
  }
  if (message.type === 'location' && message.location) {
    const { latitude, longitude, name, address } = message.location;
    return { text: '', location: { lat: Number(latitude), lng: Number(longitude), label: [name, address].filter(Boolean).join(', ') || null } };
  }
  // A photo or video with a caption is read as the caption; anything else (stickers, files, contacts…) is not understood.
  const caption = message[message.type]?.caption;
  if (caption) return { text: caption };
  return { text: '', unsupported: true };
};
