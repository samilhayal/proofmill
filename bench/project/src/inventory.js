// In-memory stock levels per SKU.

export function createInventory(initial = {}) {
  return { stock: { ...initial } };
}

export function available(inv, sku) {
  return inv.stock[sku] ?? 0;
}

export function restock(inv, sku, qty) {
  if (!Number.isInteger(qty) || qty <= 0) throw new Error('qty must be a positive integer');
  inv.stock[sku] = available(inv, sku) + qty;
}
