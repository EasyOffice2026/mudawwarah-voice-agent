import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
import { blockKey, blockFeeFor, deliveryFeeFor, findPromotion, quote } from '../src/pricing.js';
import { kuwaitMobile, missingForOrder, applyCustomerDetails } from '../src/agent.js';
import { blank } from '../src/sessions.js';

const settings = { deliveryFee: '1.000', serviceChargePercent: '0', taxPercent: '0', pickupEnabled: 'true' };
const zone = { nameEn: 'Sabah Al-Ahmad', deliveryFee: 0.5, blockFees: [{ block: '2', fee: 0.25 }] };
const FIXED = { code: 'MDAWRA2', type: 'FIXED', value: '2', minOrder: '6', maxDiscount: null };
const FREE = { code: 'FREEDEL', type: 'FREE_DELIVERY', value: '0', minOrder: '4', maxDiscount: null };
const PERCENT = { code: 'TEN', type: 'PERCENT', value: '10', minOrder: '0', maxDiscount: '1' };

test('a block is recognised however it is typed, and its own delivery fee beats the area fee', () => {
  for (const typed of ['2', 'Block 2', 'b-2', '02', 'قطعة ٢', 'ق2']) assert.equal(blockKey(typed), '2', typed);
  assert.equal(blockFeeFor(zone, 'قطعة ٢'), 0.25);
  assert.equal(blockFeeFor(zone, '3'), undefined);
  assert.equal(deliveryFeeFor('DELIVERY', zone, settings, 'Block 2'), 0.25);
  assert.equal(deliveryFeeFor('DELIVERY', zone, settings, '7'), 0.5);
  // An area without a fee of its own charges the restaurant's; pickup charges none.
  assert.equal(deliveryFeeFor('DELIVERY', { deliveryFee: null, blockFees: [] }, settings, '1'), 1);
  assert.equal(deliveryFeeFor('PICKUP', zone, settings, '2'), 0);
});

test('a promo code is found whatever its case or spacing', () => {
  assert.equal(findPromotion('mdawra 2', [FIXED, FREE]), FIXED);
  assert.equal(findPromotion('Free-Del', [FIXED, FREE]), FREE);
  assert.equal(findPromotion('SUMMER', [FIXED, FREE]), null);
  assert.equal(findPromotion('', [FIXED]), null);
});

test('totals follow the website: discount off the items, free delivery, minimum order of the code, caps', () => {
  assert.deepEqual(quote({ subtotal: 3, orderType: 'DELIVERY', settings }), { subtotal: 3, baseDeliveryFee: 1, deliveryFee: 1, discount: 0, freeDelivery: false, shortfall: 0, serviceCharge: 0, tax: 0, promoApplied: false, total: 4 });
  const fixed = quote({ subtotal: 6.5, orderType: 'DELIVERY', settings, promotion: FIXED });
  assert.deepEqual([fixed.discount, fixed.deliveryFee, fixed.total, fixed.promoApplied], [2, 1, 5.5, true]);
  // Below the code's minimum nothing comes off, and the customer is told how much is missing.
  const short = quote({ subtotal: 4.5, orderType: 'DELIVERY', settings, promotion: FIXED });
  assert.deepEqual([short.discount, short.shortfall, short.total, short.promoApplied], [0, 1.5, 5.5, false]);
  const free = quote({ subtotal: 4, orderType: 'DELIVERY', zone, block: '2', settings, promotion: FREE });
  assert.deepEqual([free.freeDelivery, free.baseDeliveryFee, free.deliveryFee, free.total, free.promoApplied], [true, 0.25, 0, 4, true]);
  // Free delivery means nothing on a pickup order.
  const pickup = quote({ subtotal: 4, orderType: 'PICKUP', settings, promotion: FREE });
  assert.deepEqual([pickup.freeDelivery, pickup.total, pickup.promoApplied], [false, 4, false]);
  // A percentage is capped, and a code never takes off more than the items cost.
  assert.equal(quote({ subtotal: 30, orderType: 'PICKUP', settings, promotion: PERCENT }).discount, 1);
  assert.equal(quote({ subtotal: 1.5, orderType: 'PICKUP', settings, promotion: { ...FIXED, minOrder: '0' } }).total, 0);
  // Service charge on the discounted items, tax on both.
  const charged = quote({ subtotal: 10, orderType: 'DELIVERY', settings: { ...settings, serviceChargePercent: '10', taxPercent: '5' }, promotion: { ...FIXED, minOrder: '0' } });
  assert.deepEqual([charged.serviceCharge, charged.tax, charged.total], [0.8, 0.44, 10.24]);
});

test('only a Kuwait mobile number is accepted, and a foreign WhatsApp number makes one required', () => {
  assert.equal(kuwaitMobile('96550001111'), '50001111');
  assert.equal(kuwaitMobile('+965 5000-1111'), '50001111');
  assert.equal(kuwaitMobile('٥٠٠٠١١١١'), '50001111');
  assert.equal(kuwaitMobile('447700900123'), null);
  assert.equal(kuwaitMobile('12345678'), null);

  const abroad = { ...blank('447700900123'), cart: [{ menuItemId: 'x', quantity: 1, optionIds: [] }], orderType: 'PICKUP', paymentMethod: 'CASH' };
  abroad.customer.name = 'Tom';
  assert.deepEqual(missingForOrder(abroad, settings).missing, ['phone']);
  applyCustomerDetails(abroad, { customer: { phone: '12345' } });
  assert.equal(abroad.customer.phone, null, 'a number that is not a Kuwait mobile is not kept');
  applyCustomerDetails(abroad, { customer: { phone: '+965 5000 1111' } });
  assert.equal(abroad.customer.phone, '50001111');
  assert.deepEqual(missingForOrder(abroad, settings).missing, []);
  // A Kuwait WhatsApp number is never asked for another one.
  assert.deepEqual(missingForOrder({ ...abroad, phone: '96550001111', customer: { name: 'Tom' } }, settings).missing, []);
});
