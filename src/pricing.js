/**
 * What the customer will pay, worked out the way the restaurant's website does it (its services/pricing.js and
 * promotionService.js), so the order summary shows the same total the website then charges. The website still
 * prices the real order itself: nothing here reaches it except the promo code.
 *
 * KWD has three decimals; every amount is rounded to them at each step, the way the receipt shows it.
 */
export const round3 = (value) => Number(Number(value).toFixed(3));

export const hasBlockFees = (zone) => Array.isArray(zone?.blockFees) && zone.blockFees.length > 0;

/**
 * A block as typed by a customer, reduced to what identifies it: "Block 2", "B2", "b-2", "02", "قطعة ٢" and "ق2"
 * are all block "2". Arabic digits count as digits; the word for block in front is dropped.
 */
export const blockKey = (text) =>
  String(text ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .toLowerCase()
    .replace(/[^a-z0-9؀-ۿ]+/g, '')
    .replace(/^(block|blk|b|قطعة|قطعه|ق)(?=[0-9])/, '')
    .replace(/^0+(?=[0-9])/, '');

/** The fee the area charges for this block, if it lists one ("Fee per block" on the area); otherwise undefined. */
export const blockFeeFor = (zone, block) => {
  const key = blockKey(block);
  if (!key) return undefined;
  const match = (Array.isArray(zone?.blockFees) ? zone.blockFees : []).find((row) => blockKey(row.block) === key);
  return match && Number.isFinite(Number(match.fee)) ? Number(match.fee) : undefined;
};

/** The delivery fee before any promo code: none for pickup; the block's own fee, else the area's, else the restaurant's. */
export const deliveryFeeFor = (orderType, zone, settings, block) =>
  orderType === 'PICKUP' ? 0 : round3(blockFeeFor(zone, block) ?? zone?.deliveryFee ?? settings?.deliveryFee ?? 0);

const codeKey = (code) => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '');

/** The running promotion a code belongs to, or null. Case, spaces and dashes do not matter ("mdawra 2" = MDAWRA2). */
export const findPromotion = (code, promotions) => {
  const wanted = codeKey(code);
  if (!wanted) return null;
  return (promotions || []).find((p) => codeKey(p.code) === wanted) || null;
};

/**
 * The totals of an order. `promotion` is a running promotion from the website (or null). A code below its minimum
 * order gives nothing and reports the `shortfall`; a free-delivery code gives nothing on a pickup order. `promoApplied`
 * says whether the code changes this order, which is also whether it should be sent with it.
 */
export const quote = ({ subtotal, orderType, zone = null, block, settings = {}, promotion = null }) => {
  const baseDeliveryFee = deliveryFeeFor(orderType, zone, settings, block);
  let discount = 0;
  let freeDelivery = false;
  let shortfall = 0;
  if (promotion) {
    const minimum = Number(promotion.minOrder || 0);
    if (subtotal < minimum) shortfall = round3(minimum - subtotal);
    else if (promotion.type === 'FREE_DELIVERY') freeDelivery = orderType !== 'PICKUP';
    else {
      discount = promotion.type === 'PERCENT' ? (subtotal * Number(promotion.value)) / 100 : Number(promotion.value);
      if (promotion.maxDiscount != null) discount = Math.min(discount, Number(promotion.maxDiscount));
      // A code never takes off more than the items cost.
      discount = round3(Math.max(0, Math.min(discount, subtotal)));
    }
  }
  const deliveryFee = freeDelivery ? 0 : baseDeliveryFee;
  const discounted = round3(subtotal - discount);
  const serviceCharge = round3((discounted * Number(settings.serviceChargePercent || 0)) / 100);
  const tax = round3(((discounted + serviceCharge) * Number(settings.taxPercent || 0)) / 100);
  return {
    subtotal: round3(subtotal),
    baseDeliveryFee,
    deliveryFee,
    discount,
    freeDelivery,
    shortfall,
    serviceCharge,
    tax,
    promoApplied: Boolean(promotion) && (discount > 0 || freeDelivery),
    total: round3(discounted + deliveryFee + serviceCharge + tax),
  };
};
