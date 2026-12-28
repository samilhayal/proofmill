import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addItem, createCart, totalCents } from '../src/cart.js';

const cart = (cents) => { const c = createCart(); addItem(c, 'a', cents, 1); return c; };
test('oracle: discount codes', () => {
  assert.equal(totalCents(cart(10000)), 10000);
  assert.equal(totalCents(cart(10000), 'YUZDE10'), 9000);
  assert.equal(totalCents(cart(12345), 'YUZDE10'), 11111);
  assert.equal(totalCents(cart(999), 'yuzde10'), 899);
  assert.equal(totalCents(cart(20000), 'IND50'), 15000);
  assert.equal(totalCents(cart(3000), 'IND50'), 0);
  assert.equal(totalCents(cart(3000), 'ind50'), 0);
  assert.throws(() => totalCents(cart(1000), 'BEDAVA'));
});
test('oracle: multi-line cart', () => {
  const c = createCart(); addItem(c, 'a', 2500, 2); addItem(c, 'b', 1999, 3);
  assert.equal(totalCents(c, 'YUZDE10'), Math.round(10997 * 0.9));
});
