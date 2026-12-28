import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addItem, createCart, removeItem, subtotalCents } from '../src/cart.js';

test('subtotal sums lines', () => {
  const c = createCart();
  addItem(c, 'a', 1000, 2);
  addItem(c, 'b', 250);
  assert.equal(subtotalCents(c), 2250);
});
test('removing part of a line keeps it', () => {
  const c = createCart();
  addItem(c, 'a', 1000, 3);
  removeItem(c, 'a', 1);
  assert.equal(c.items[0].qty, 2);
});
