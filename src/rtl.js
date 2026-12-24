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
 * A line with a web link is left as it is. A message that is mostly English gets no marks.
 *
 * In every message, Arabic or English, an amount and its currency are joined by a no-break space (U+00A0): "1.500 KWD",
 * "KWD 48.250" and "1.500 د.ك", the bot's own lines and the model's sentences alike, so a narrow bubble never puts
 * the currency on the next line away from its number.
 */

const RLM = '\u200F';
const LRM = '\u200E';
const ARABIC_LETTER = /[\u0621-\u064A\u0671-\u06D3\u06FA-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_LETTER = /[A-Za-z]/g;
const DIGIT = /[0-9\u0660-\u0669\u06F0-\u06F9]/;
const LINK = /https?:\/\/\S+/gi;
const NBSP = '\u00A0';
const KWD_BEFORE = /\b(?:KWD|KD)\s*(\d+(?:[.,]\d+)?)/g;
const KWD_AFTER = /(\d+(?:[.,]\d+)?)\s*(?:KWD|KD)\b/g;
// An amount, in Western or Arabic-Indic digits ("1.500", "٣٫٨٠٠"), and the currency next to it, with spaces between
// them on the same line (never across a line break).
const NUM = '[0-9\u0660-\u0669\u06F0-\u06F9]+(?:[.,\u066B][0-9\u0660-\u0669\u06F0-\u06F9]+)?';
const AMOUNT_THEN_CURRENCY = new RegExp(`(${NUM})[ \\t\\u00A0]+(KWD\\b|KD\\b|د\\.ك)`, 'g');
const CURRENCY_THEN_AMOUNT = new RegExp(`\\b(KWD|KD)[ \\t\\u00A0]+(${NUM})`, 'g');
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
    .replace(KWD_BEFORE, (_, amount) => `${amount}${NBSP}د.ك`)
    .replace(KWD_AFTER, (_, amount) => `${amount}${NBSP}د.ك`)
    .replace(PHONE, (found) => (splitsApart(found) ? `${LRM}${found}` : found));
  return `${RLM}${out}`;
};

/** Every amount and its currency joined by a no-break space ("1.500 KWD" → "1.500\u00A0KWD"). */
export const glue = (text) =>
  typeof text !== 'string'
    ? text
    : text.replace(AMOUNT_THEN_CURRENCY, `$1${NBSP}$2`).replace(CURRENCY_THEN_AMOUNT, `$1${NBSP}$2`);

/**
 * The text as it should go out: amounts glued to their currency, and an Arabic text also marked line by line.
 * Applying it twice changes nothing more.
 */
export const rtl = (text) => {
  if (typeof text !== 'string') return text;
  if (!isArabic(text)) return glue(text);
  return glue(text.split('\n').map(line).join('\n'));
};
