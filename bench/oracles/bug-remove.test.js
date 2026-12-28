import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addItem, createCart, removeItem } from '../src/cart.js';

const cart = (...skus) => { const c = createCart(); for (const s of skus) addItem(c, s, 100, 1); return c; };
test('oracle: removing last unit removes exactly that line', () => {
  const c = cart('a', 'b');
  removeItem(c, 'b', 1);
  assert.deepEqual(c.items.map((i) => i.sku), ['a']);
  const d = cart('a', 'b', 'c');
  removeItem(d, 'a');
  assert.deepEqual(d.items.map((i) => i.sku), ['b', 'c']);
  const e = cart('x');
  removeItem(e, 'x');
  assert.deepEqual(e.items, []);
});
test('oracle: partial removal and missing sku still behave', () => {
  const c = createCart(); addItem(c, 'a', 100, 3); removeItem(c, 'a', 2);
  assert.equal(c.items[0].qty, 1);
  assert.throws(() => removeItem(c, 'zz'));
});
