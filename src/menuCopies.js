/**
 * The website lists some dishes twice: in their own category and once more, as a separate item, in a featured row
 * such as "Picks for you". There it is a shortcut; in WhatsApp's catalogue and menus it reads as the same dish
 * twice. So on WhatsApp a dish with the same English name and price is shown once.
 *
 * The copy in the later category stays (featured rows come first), an orderable copy before one that is sold out.
 * The dish that stays remembers the hidden copies in `alsoIds`, so a cart that still holds a hidden copy's ID
 * (WhatsApp keeps an old catalogue for a while) orders the dish that stays.
 */
const orderable = (item) => item.isAvailable !== false && !item.isOutOfStock;
const keyOf = (item) => {
  const name = String(item.nameEn || item.nameAr || '').trim().toLowerCase();
  return name ? `${name}|${Number(item.price)}` : `id:${item.id}`;
};

export const withoutCopies = (categories) => {
  const kept = new Map();
  for (const category of categories || []) {
    for (const item of category.items || []) {
      const current = kept.get(keyOf(item));
      if (!current || orderable(item) || !orderable(current)) kept.set(keyOf(item), item);
    }
  }
  const hidden = new Map();
  for (const category of categories || []) {
    for (const item of category.items || []) {
      const keeper = kept.get(keyOf(item));
      if (keeper.id !== item.id) hidden.set(keeper.id, [...new Set([...(hidden.get(keeper.id) || []), item.id])]);
    }
  }
  if (!hidden.size) return categories;
  return categories.map((category) => ({
    ...category,
    items: (category.items || [])
      .filter((item) => kept.get(keyOf(item)).id === item.id)
      .map((item) => (hidden.has(item.id) ? { ...item, alsoIds: hidden.get(item.id) } : item)),
  }));
};
