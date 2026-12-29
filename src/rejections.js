import { money } from './agent.js';
import { branchName, zoneName } from './branches.js';

/**
 * The website says why it refused an order (409/422) in English only. An Arabic customer gets the same reason in
 * Arabic, with the dish, branch and area names in Arabic where the menu has them. An English customer gets the
 * website's own text, as before. A reason not known here still reaches an Arabic customer in Arabic (generic).
 */
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

const itemAr = (name, catalogue) => {
  const entry = (catalogue?.items || []).find((c) => same(c.item?.nameEn, name));
  return entry?.item?.nameAr || name;
};
const branchAr = (name, branches) => {
  const branch = (branches || []).find((b) => same(b.nameEn, name));
  return branch ? branchName(branch, 'ar') : name;
};
const zoneAr = (name, zones) => {
  const zone = (zones || []).find((z) => same(z.nameEn, name) || same(z.nameAr, name));
  return zone ? zoneName(zone, 'ar') : name;
};
/** " It opens at 4:00 PM (another day)." → " يفتح الساعة 4:00 PM (يوم ثاني)." */
const opensAr = (rest) => {
  const match = /It opens at (.+?)( \(another day\))?\.?\s*$/.exec(rest || '');
  return match ? ` يفتح الساعة ${match[1]}${match[2] ? ' (يوم ثاني)' : ''}.` : '';
};

const CHANGE = 'احذفه من الطلب أو اختر شي ثاني.';

const RULES = [
  [/^(.+) is sold out at our (.+) branch right now\.?$/, (m, s) => `${itemAr(m[1], s.catalogue)} خلص في فرع ${branchAr(m[2], s.branches)} الحين. ${CHANGE}`],
  [/^(.+) is currently unavailable\.?$/, (m, s) => `${itemAr(m[1], s.catalogue)} مو متوفر الحين. ${CHANGE}`],
  [/^The restaurant is currently closed for orders\.?$/, () => 'المطعم ما يستقبل طلبات الحين.'],
  [/^Our (.+) branch, which delivers to (.+), is closed right now\.(.*)$/, (m, s) => `فرع ${branchAr(m[1], s.branches)} اللي يوصّل ${zoneAr(m[2], s.zones)} مسكّر الحين.${opensAr(m[3])}`],
  [/^Our (.+) branch is closed right now\.(.*)$/, (m, s) => `فرع ${branchAr(m[1], s.branches)} مسكّر الحين.${opensAr(m[2])}`],
  [/^Delivery to (.+) is not available right now\.?$/, (m, s) => `التوصيل إلى ${zoneAr(m[1], s.zones)} مو متوفر الحين.`],
  [/^Sorry, we do not deliver to (.+) yet\.?$/, (m, s) => `للأسف ما نوصّل إلى ${zoneAr(m[1], s.zones)} حالياً.`],
  [/^Please choose your delivery area\.?$/, () => 'اختر منطقة التوصيل من فضلك.'],
  [/^Minimum order value is KWD ([\d.]+)\.?$/, (m) => `أقل قيمة للطلب ${money(m[1], 'ar')}.`],
  [/^This restaurant is not accepting pickup orders\.?$/, () => 'الاستلام من الفرع مو متاح الحين.'],
  [/^This restaurant is not accepting delivery orders\.?$/, () => 'التوصيل مو متاح الحين.'],
  [/^That pickup location is not taking orders\.?$/, () => 'فرع الاستلام هذا ما يستقبل طلبات الحين.'],
  [/^Please choose the branch you will pick up from\.?$/, () => 'اختر الفرع اللي بتستلم منه من فضلك.'],
  [/^Please choose a payment method and pay online to place your order\.?$/, () => 'اختر طريقة الدفع وادفع أونلاين عشان نسجل طلبك.'],
];

const GENERIC_AR = 'ما قدرنا نسجل هذا الطلب، وما انخصم شي. عدّل الطلب وجرّب مرة ثانية.';

/** The reason for a refused order, in the customer's language. `store` gives catalogue, branches and zones. */
export const localRejection = (message, lang, store = {}) => {
  const text = String(message || '').trim();
  if (lang !== 'ar') return text;
  for (const [pattern, say] of RULES) {
    const match = pattern.exec(text);
    if (match) return say(match, store);
  }
  return GENERIC_AR;
};
