/**
 * Arabic lines with numbers, as WhatsApp shows them on a phone. A line is laid out in the direction of its first
 * letter, and digits, "×", "=", "+" and spaces take their place from what is around them: "2 × شاورما: 2 × 1.500 KWD"
 * came out jumbled, the Latin "KWD" pulling the numbers around it, and "+965 2200 0000" with its groups reversed.
 *
 * In a message that is mostly Arabic, each line with a number:
 * - starts with a right-to-left mark (U+200F), so it is laid out right to left whatever comes first in it;
 * - says د.ك instead of KWD, after the amount ("KWD 1.500" and "1.500 KWD" become "1.500 د.ك"), so no Latin word
 *   sits among the numbers (this also mends the model's own sentences and the website's daily report);
 * - keeps a phone number written in groups left to right, with a left-to-right mark (U+200E) before it.
 * A line with a web link is left as it is. A message that is mostly English is not touched at all.
 */

const RLM = '\u200F';
const LRM = '\u200E';
const ARABIC_LETTER = /[\u0621-\u064A\u0671-\u06D3\u06FA-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_LETTER = /[A-Za-z]/g;
const DIGIT = /[0-9\u0660-\u0669\u06F0-\u06F9]/;
const LINK = /https?:\/\/\S+/gi;
const KWD_BEFORE = /\b(?:KWD|KD)\s*(\d+(?:[.,]\d+)?)/g;
const KWD_AFTER = /(\d+(?:[.,]\d+)?)\s*(?:KWD|KD)\b/g;
// Seven digits or more in groups: a phone number. Only groups split by spaces, or after a "+", come apart in a
// right-to-left line ("2200-0000" and the date "2026-12-23" stay whole). Not one already marked, and not digits
// that are part of a word ("AQE20261215-0002").
const PHONE = /(?<![\w\u200E+])\+?\d[\d -]{5,}\d/g;
const splitsApart = (found) => found.replace(/\D/g, '').length >= 7 && (found.startsWith('+') || / /.test(found));

/** More Arabic letters than Latin ones, links and the currency word left out. */
export const isArabic = (text) => {
  const value = String(text ?? '').replace(LINK, '').replace(/\b(?:KWD|KD)\b/g, '');
  return (value.match(ARABIC_LETTER) || []).length > (value.match(LATIN_LETTER) || []).length;
};

const line = (text) => {
  // Already done (it starts with the mark): never marked twice.
  if (text.startsWith(RLM) || !DIGIT.test(text) || /https?:\/\//i.test(text)) return text;
  const out = text
    .replace(KWD_BEFORE, (_, amount) => `${amount} د.ك`)
    .replace(KWD_AFTER, (_, amount) => `${amount} د.ك`)
    .replace(PHONE, (found) => (splitsApart(found) ? `${LRM}${found}` : found));
  return `${RLM}${out}`;
};

/** The text as it should go out; the same text back when it is not Arabic. Applying it twice changes nothing more. */
export const rtl = (text) => {
  if (typeof text !== 'string' || !isArabic(text)) return text;
  return text.split('\n').map(line).join('\n');
};
