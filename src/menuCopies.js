/**
 * The website lists some dishes twice: in their own category and once more, as a separate item, in a featured row
 * such as "Picks for you". There it is a shortcut; in WhatsApp's catalogue and menus it reads as the same dish
 * twice. So on WhatsApp such a dish is shown once.
 *
 * Two items are the same dish only when something says so:
 * - they carry the same product id from the restaurant's till system (`foodicsProductId`), or
 * - an alias names one as a copy of the other ("copyId=dishId"): the ones kept in this file, or MENU_ALIASES.
 * A shared name and price says nothing: two different dishes can be called the same and cost the same (a "Mix"
 * in two sizes of bread, a drink in a can and in a bottle), and hiding one of them would take it off the menu.
 *
 * Of a dish listed more than once, one item stays: an orderable one before one that is sold out; the dish an alias
 * points to before its copy; otherwise the one in the later category (featured rows come first). The item that
 * stays remembers the hidden ones in `alsoIds`, and every way an item id reaches a cart goes through `itemIndex`,
 * so a cart that still holds a hidden copy's id (WhatsApp keeps an old catalogue for a while, a customer has an
 * old menu page open, a saved conversation is picked up again) orders the dish that stays.
 */
import { config } from './config.js';

const orderable = (item) => item.isAvailable !== false && !item.isOutOfStock;

/**
 * The dishes the website's "Picks for you" row repeats (read 2026-12-13): the copy's id → the dish's id. These are
 * the four pairs WhatsApp already showed once while a shared name and price was taken as proof; they are written
 * down here so that nothing changes for customers now that it is not. MENU_ALIASES, when set, is used instead of
 * this list ("none" for no aliases at all).
 */
export const MENU_ALIASES = new Map([
  // Super MIX: the two items have different photos on the website. Confirm with the restaurant that it is one dish.
  ['1b04d50b-ca29-4235-8d72-7b0bf990d804', 'a1725640-63e9-4f80-8f23-ce547e1802e2'],
  // Khalia Cinnabon
  ['80bb0182-8f49-4290-a5f1-105987b86afc', '8ceb0e71-1571-4512-ad17-5a2a62e2812c'],
  // Pepsi
  ['3a509dd0-2065-4609-a9a7-bf1ceed26ccb', 'c48700e7-e306-4ffb-a3ff-a5f285750078'],
  // TURKI
  ['6a69b140-5cd2-4def-b833-9b0864aa4719', '245be0f6-31ad-42d9-9507-cc3025f8fa85'],
]);

/** MENU_ALIASES: "copyId=dishId", several separated by "|", "," or new lines. Returns Map(copyId → dishId). */
export const parseMenuAliases = (text) => {
  const aliases = new Map();
  if (String(text || '').trim().toLowerCase() === 'none') return aliases;
  for (const entry of String(text || '').split(/[|,\r\n]+/)) {
    if (!entry.trim()) continue;
    const parts = entry.split('=').map((part) => part.trim());
    if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === parts[1]) {
      console.warn(`[menu] MENU_ALIASES: "${entry.trim().slice(0, 80)}" is not "copyId=dishId", ignored`);
      continue;
    }
    aliases.set(parts[0], parts[1]);
  }
  return aliases;
};

// Read again only when the setting changes (tests change it; in production it is read once).
let parsedFrom = null;
let parsed = new Map();
const configured = () => {
  if (config.menuAliases !== parsedFrom) {
    parsedFrom = config.menuAliases;
    // The setting replaces the list kept here; without it, the list kept here is used.
    parsed = String(parsedFrom || '').trim() ? parseMenuAliases(parsedFrom) : MENU_ALIASES;
  }
  return parsed;
};

export const withoutCopies = (categories, aliases = configured()) => {
  const byId = new Map((categories || []).flatMap((c) => c.items || []).map((item) => [item.id, item]));
  // The dish an item stands for: itself, or the item its alias names (when that one is on the menu).
  const dishOf = (item) => {
    let id = item.id;
    for (let step = 0; step < 5 && aliases.has(id) && byId.has(aliases.get(id)); step += 1) id = aliases.get(id);
    return byId.get(id);
  };
  const tillId = (item) => String(item.foodicsProductId ?? '').trim();
  const keyOf = (item) => {
    const dish = dishOf(item);
    return tillId(dish) ? `till:${tillId(dish)}` : `id:${dish.id}`;
  };
  // Every dish with the items that are it, in menu order. The same item sitting in two categories (one id) is one item.
  const dishes = new Map();
  for (const item of byId.values()) dishes.set(keyOf(item), [...(dishes.get(keyOf(item)) || []), item]);
  const hidden = new Map();
  const stays = new Set();
  for (const items of dishes.values()) {
    const pool = items.some(orderable) ? items.filter(orderable) : items;
    const named = pool.find((item) => items.some((other) => other.id !== item.id && dishOf(other).id === item.id));
    const keeper = named || pool.at(-1);
    stays.add(keeper.id);
    if (items.length > 1) hidden.set(keeper.id, items.filter((item) => item.id !== keeper.id).map((item) => item.id));
  }
  if (!hidden.size) return categories;
  return categories.map((category) => ({
    ...category,
    items: (category.items || []).filter((item) => stays.has(item.id)).map((item) => (hidden.has(item.id) ? { ...item, alsoIds: hidden.get(item.id) } : item)),
  }));
};

/**
 * Every id an item of these categories answers to (its own and those of its hidden copies) → the item. The one
 * place an id from outside (a WhatsApp cart, the menu page, the order form, a saved cart, a tapped list row) is
 * turned into a menu item, so a hidden copy means the same dish everywhere.
 */
export const itemIndex = (categories) => new Map((categories || []).flatMap((c) => (c.items || []).flatMap((item) => [item.id, ...(item.alsoIds || [])].map((id) => [id, item]))));

/** Cart lines that became the same line (same dish, same options) once copies were resolved are one line. */
export const mergeLines = (lines) => {
  const merged = [];
  for (const line of lines || []) {
    const options = [...(line.optionIds || [])].sort().join(',');
    const same = merged.find((other) => other.menuItemId === line.menuItemId && [...(other.optionIds || [])].sort().join(',') === options);
    if (same) same.quantity = Math.min(20, same.quantity + line.quantity);
    else merged.push(line);
  }
  return merged;
};
