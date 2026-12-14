/**
 * The order of the menu on WhatsApp.
 *
 * The website's own order is the starting point: its API lists categories by their `displayOrder` (set by dragging
 * them in the website dashboard) and the items of each by theirs, and its menu page shows them as they come. The
 * restaurant asked for one change on WhatsApp: the dishes first, Drinks and Ice Cream at the bottom. On the
 * website today Drinks sits above the Khalia desserts, so the website's order alone does not give that.
 *
 * The categories to put last are named by the website's category id (or its slug), never by their English or
 * Arabic name, so renaming one or showing it in Arabic changes nothing. Everything else keeps the website's order,
 * and the items inside every category are never moved.
 */

const keysOf = (setting) =>
  String(setting || '')
    .split(',')
    .map((key) => key.trim().toLowerCase())
    .filter((key) => key && key !== 'none');

/** Where a category goes among the last ones (its first id or slug in the list), or -1 when it is not one of them. */
const lastRank = (category, keys) => {
  const ids = [category.id, category.slug].filter(Boolean).map((v) => String(v).toLowerCase());
  return keys.findIndex((key) => ids.includes(key));
};

/**
 * The menu without the categories the restaurant does not sell on WhatsApp (`hiddenSetting`, by id or slug, as
 * for `arrangeMenu`; the restaurant asked on 2026-12-15 to remove Ice Cream). Their items are left out everywhere,
 * also where another category (a featured row) lists them, and a category left empty goes too. The website is
 * not changed.
 */
export const hideCategories = (categories, hiddenSetting) => {
  const keys = keysOf(hiddenSetting);
  if (!keys.length || !Array.isArray(categories)) return categories;
  const hidden = categories.filter((category) => lastRank(category, keys) !== -1);
  if (!hidden.length) return categories;
  const hiddenItems = new Set(hidden.flatMap((category) => (category.items || []).map((item) => item.id)));
  return categories
    .filter((category) => !hidden.includes(category))
    .map((category) => {
      const items = (category.items || []).filter((item) => !hiddenItems.has(item.id));
      return items.length === (category.items || []).length ? category : { ...category, items };
    })
    .filter((category) => !category.items || category.items.length);
};

/**
 * The website's categories in WhatsApp's order: those named in `lastSetting` moved to the end in the order named,
 * all others as the website sent them. The categories and their items are the same objects, only reordered.
 */
export const arrangeMenu = (categories, lastSetting) => {
  const keys = keysOf(lastSetting);
  if (!keys.length || !Array.isArray(categories)) return categories;
  const ranked = categories.map((category, index) => ({ category, index, rank: lastRank(category, keys) }));
  const first = ranked.filter((c) => c.rank === -1);
  const last = ranked.filter((c) => c.rank !== -1).sort((a, b) => a.rank - b.rank || a.index - b.index);
  return [...first, ...last].map((c) => c.category);
};
