import { wordsOf } from './words.js';

/**
 * Whether a message is a plain yes to the order summary: "yes", "ok confirm", "place the order", "إي", "نعم أكد
 * الطلب", "تمام". Only such a message (typed or spoken) places an order, and only while a summary is waiting for
 * its answer. Anything with another word in it ("yes but add a cola", "ok how long?", "can I pay cash?") is not a
 * yes: it goes to the sales agent, which can show the summary again but can never place the order itself.
 */
const YES = new Set(['yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'confirm', 'confirmed', 'correct', 'اي', 'ايه', 'ايوه', 'ايوا', 'نعم', 'اكيد', 'تمام', 'اوكي', 'اوك', 'اكد', 'اكده', 'اكدها', 'تاكيد', 'موافق', 'موافقه', 'صح', 'مضبوط']);
// Words that may stand beside a yes without changing it.
const FILLER = new Set(['please', 'pls', 'it', 'the', 'my', 'order', 'that', 'this', 'is', 'thanks', 'thank', 'you', 'now', 'الطلب', 'طلبي', 'لو', 'سمحت', 'شكرا', 'الحين', 'يالله', 'يلا']);
const ORDER_IT = /^(please )?(place|submit|send|confirm) (it|order|the order|my order)( please| now)?$|^go ahead( please)?$/;

const NO = new Set(['no', 'nope', 'nah', 'not', 'wrong', 'لا', 'لاء', 'مو', 'غلط', 'خطا']);
const NO_FILLER = new Set(['it', 'is', 'that', 'this', 'thanks', 'please', 'sorry', 'هذي', 'هذا', 'شكرا', 'سوري', 'المنطقه']);

/** A plain no ("no", "nope, wrong", "لا", "مو هذي"), for a yes/no question the system asked in fixed words. */
export const isNo = (text) => {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 40) return false;
  if (/^(👎|❌)[\u{1F3FB}-\u{1F3FF}️]*$/u.test(raw)) return true;
  const words = wordsOf(raw);
  if (!words.length || words.length > 4) return false;
  return words.some((word) => NO.has(word)) && words.every((word) => NO.has(word) || NO_FILLER.has(word));
};

export const isYes = (text) => {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 60) return false;
  // A thumbs-up on its own is a yes on WhatsApp.
  if (/^(👍|👌|✅)[\u{1F3FB}-\u{1F3FF}️]*$/u.test(raw)) return true;
  const words = wordsOf(raw);
  if (!words.length || words.length > 5) return false;
  if (ORDER_IT.test(words.join(' '))) return true;
  return words.some((word) => YES.has(word)) && words.every((word) => YES.has(word) || FILLER.has(word));
};
