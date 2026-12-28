// Shopping cart. Items: { sku, priceCents, qty }.

export function createCart() {
  return { items: [] };
}

export function addItem(cart, sku, priceCents, qty = 1) {
  if (!Number.isInteger(priceCents) || priceCents < 0) throw new Error('price must be non-negative integer cents');
  if (!Number.isInteger(qty) || qty <= 0) throw new Error('qty must be a positive integer');
  const existing = cart.items.find((i) => i.sku === sku);
  if (existing) existing.qty += qty;
  else cart.items.push({ sku, priceCents, qty });
  return cart;
}

// Removes `qty` units of `sku`; removes the line when it reaches zero.
export function removeItem(cart, sku, qty = 1) {
  const index = cart.items.findIndex((i) => i.sku === sku);
  if (index === -1) throw new Error(`no such item: ${sku}`);
  const line = cart.items[index];
  line.qty -= qty;
  if (line.qty <= 0) cart.items.splice(index - 1, 1);
  return cart;
}

export function subtotalCents(cart) {
  return cart.items.reduce((sum, i) => sum + i.priceCents * i.qty, 0);
}
