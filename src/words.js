/**
 * Comparing what a customer wrote with names from the website (menu items, delivery areas): the same word spelled a
 * little differently ("shwarma", "Ahmed" for "Ahmad", "تيركي" for "تركي") still counts as that word.
 */

/** Lower case, with Arabic letter forms evened out and the marks above and below letters taken off. */
export const plain = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[ً-ٟـ]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');

/** The words of a text (letters and digits, Latin or Arabic), in order. */
export const wordsOf = (text) => plain(text).split(/[^a-z0-9؀-ۿ]+/).filter(Boolean);

/** How many single-letter changes turn one word into the other; stops counting past `max`. */
export const editDistance = (a, b, max = 2) => {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, current[j]);
    }
    if (best > max) return max + 1;
    previous = current;
  }
  return previous[b.length];
};

/**
 * The same word, allowing for a slip: one letter in a word of `from` letters or more, two in a word of eight or
 * more. Shorter words must be identical ("tea" is not "sea").
 */
export const sameWord = (a, b, from = 4) => {
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (shorter < from) return false;
  return editDistance(a, b, 2) <= (shorter >= 8 ? 2 : 1);
};

/** An Arabic word as written and without "ال", "و", "بال", "لل" in front, so "والكرك" is also "كرك". */
export const arabicForms = (word) => {
  const forms = new Set([word]);
  for (const prefix of ['وبال', 'وال', 'ولل', 'بال', 'لل', 'ال', 'و']) {
    if (word.startsWith(prefix) && word.length - prefix.length >= 3) forms.add(word.slice(prefix.length));
  }
  return [...forms];
};
