import { config } from './config.js';

/**
 * Payment links.
 *
 * `website` is how the restaurant is paid today: the order is placed through the restaurant's website, which
 * answers with its own payment page for that order (Tap: KNET, cards, Apple Pay) and keeps the order from the
 * kitchen until it is paid. This service holds no gateway key in that mode, and there is no falling back to cash.
 *
 * `myfatoorah` is a gateway called from here; `mock` hands out a link on this server that marks the invoice paid
 * when opened, for demos and tests. `none` means orders are cash/card on delivery only.
 */

/** True when the restaurant's website takes the payment (see above). */
export const viaWebsite = () => config.payment.provider === 'website';

const takes = (settings) => String(settings?.paymentMethods || '').split(',').map((m) => m.trim().toUpperCase());

/**
 * The payment method a WhatsApp "pay online" order is sent to the website with. Mdawra has no ONLINE value, and
 * the method decides which Tap page the website opens (its payment/tap.js, `sourceFor`): KNET opens the KNET page
 * only, CARD the card form only, APPLE_PAY Tap's page with every method the restaurant's Tap account has (KNET,
 * cards, and Apple Pay on an Apple device that can use it). The customer has not picked a method yet, so where
 * the restaurant takes Apple Pay that full page is asked for; else KNET, else CARD. The website refuses a method
 * the restaurant does not take, and once paid it records how the customer really paid.
 */
export const websiteMethod = (settings) => ['APPLE_PAY', 'KNET', 'CARD'].find((m) => takes(settings).includes(m)) || 'KNET';

/**
 * The ways to pay that the customer's payment page offers for sure, as KNET / CARD / APPLE_PAY, for the messages
 * that name them. Through the website: the restaurant's own online methods on the full page, else the one method
 * that page is opened on. Apple Pay shows only on an Apple device that can use it; on any other the rest remain.
 */
export const onlineWays = (settings) => {
  if (!viaWebsite()) return ['KNET', 'CARD'];
  const method = websiteMethod(settings);
  return method === 'APPLE_PAY' ? ['KNET', 'CARD', 'APPLE_PAY'].filter((m) => takes(settings).includes(m)) : [method];
};

const myfatoorahRequest = async (path, body) => {
  const { apiKey, baseUrl } = config.payment.myfatoorah;
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    // No call may hang: a customer's messages wait for one another.
    signal: AbortSignal.timeout(30_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.IsSuccess === false) throw new Error(data.Message || `MyFatoorah request failed with status ${response.status}`);
  return data.Data ?? data;
};

const myfatoorah = {
  createPaymentLink: async ({ order, phone, lang, callbackUrl }) => {
    const data = await myfatoorahRequest('/v2/SendPayment', {
      CustomerName: order.customerName,
      NotificationOption: 'LNK',
      InvoiceValue: Number(order.total),
      DisplayCurrencyIso: config.payment.myfatoorah.currency,
      CustomerMobile: String(phone).replace(/^965/, '').replace(/\D/g, '').slice(-8),
      MobileCountryCode: '+965',
      Language: lang === 'ar' ? 'ar' : 'en',
      CustomerReference: order.orderNumber,
      CallBackUrl: callbackUrl,
      ErrorUrl: callbackUrl,
    });
    return { url: data.InvoiceURL, reference: String(data.InvoiceId) };
  },
  /** Confirms with MyFatoorah directly so a spoofed callback cannot mark an order paid. */
  getPaymentStatus: async (query) => {
    const paymentId = query.paymentId || query.PaymentId;
    const invoiceId = query.invoiceId || query.InvoiceId || query.Id;
    const data = await myfatoorahRequest('/v2/GetPaymentStatus', paymentId ? { Key: paymentId, KeyType: 'PaymentId' } : { Key: String(invoiceId), KeyType: 'InvoiceId' });
    const status = String(data.InvoiceStatus || '').toLowerCase();
    return { reference: String(data.InvoiceId), paid: status === 'paid', failed: ['failed', 'canceled', 'cancelled', 'expired'].includes(status) };
  },
};

const mockPaid = new Set();
const mock = {
  createPaymentLink: async ({ order }) => ({
    url: `${config.publicUrl}/payments/mock/pay?ref=${encodeURIComponent(order.id)}`,
    reference: order.id,
  }),
  getPaymentStatus: async (query) => {
    const reference = String(query.ref || query.reference || '');
    return { reference, paid: mockPaid.has(reference), failed: false };
  },
  markPaid: (reference) => mockPaid.add(reference),
};

const providers = { myfatoorah, mock };

export const provider = () => providers[config.payment.provider] || null;

/**
 * Whether a customer can pay online right now. Through the website that is the restaurant's own switch, read from
 * its settings (`onlinePayment`), so it is only known once the settings are passed in.
 */
export const isOnlinePaymentEnabled = (settings) => {
  if (viaWebsite()) return settings?.onlinePayment === 'true';
  if (config.payment.provider === 'myfatoorah') return Boolean(config.payment.myfatoorah.apiKey);
  return config.payment.provider === 'mock';
};

export const createPaymentLink = ({ order, phone, lang }) =>
  provider().createPaymentLink({ order, phone, lang, callbackUrl: `${config.publicUrl}/payments/callback` });

export const getPaymentStatus = (query) => provider().getPaymentStatus(query);

export const markMockPaid = (reference) => mock.markPaid(reference);
