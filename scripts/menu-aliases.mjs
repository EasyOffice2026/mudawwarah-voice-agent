// npm run menu:aliases
// Lists menu items that look like a second listing of another item (same English name, same price), as candidates
// for MENU_ALIASES. Nothing is changed anywhere: it reads the website's public menu and prints.
//
// The list is a starting point, not an answer: two different dishes can share a name and a price. Check each pair
// before putting it in MENU_ALIASES.
import { config } from '../src/config.js';

const response = await fetch(`${config.mdawra.apiUrl}/categories`, { headers: { 'X-Tenant': config.mdawra.tenant }, signal: AbortSignal.timeout(90_000) });
if (!response.ok) {
  console.error(`The website answered ${response.status}; nothing to list.`);
  process.exit(1);
}
const categories = await response.json();
const byLook = new Map();
const seen = new Set();
for (const category of categories) {
  for (const item of category.items || []) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const look = `${String(item.nameEn || item.nameAr || '').trim().toLowerCase()}|${Number(item.price)}`;
    byLook.set(look, [...(byLook.get(look) || []), { ...item, category: category.nameEn }]);
  }
}
const pairs = [];
for (const items of byLook.values()) {
  if (items.length < 2) continue;
  // The later category is the dish's own; what comes before it (a featured row) is the copy.
  const dish = items.at(-1);
  for (const copy of items.slice(0, -1)) {
    const sameTill = copy.foodicsProductId && copy.foodicsProductId === dish.foodicsProductId;
    const samePhoto = copy.imageId && copy.imageId === dish.imageId;
    console.log(`${copy.id}=${dish.id}`);
    console.log(`    ${dish.nameEn} (${Number(dish.price).toFixed(3)} KWD): "${copy.category}" is a copy of "${dish.category}"? ${sameTill ? 'Same till product: already shown once.' : samePhoto ? 'Same photo.' : 'DIFFERENT PHOTOS: look at both before using this one.'}`);
    if (!sameTill) pairs.push(`${copy.id}=${dish.id}`);
  }
}
const { MENU_ALIASES } = await import('../src/menuCopies.js');
const known = pairs.filter((pair) => MENU_ALIASES.get(pair.split('=')[0]) === pair.split('=')[1]).length;
if (pairs.length) console.log(`\n${known} of these ${pairs.length} are already in src/menuCopies.js (used while MENU_ALIASES is empty).\nTo set them yourself, if every pair above is right:\nMENU_ALIASES=${pairs.join('|')}`);
else console.log('No two items share a name and a price.');
