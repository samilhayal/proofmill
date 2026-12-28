import { test } from 'node:test';
import assert from 'node:assert/strict';
import { available, createInventory, release, reserve, restock } from '../src/inventory.js';

test('oracle: reserve and release', () => {
  const inv = createInventory({ a: 5 });
  reserve(inv, 'a', 3);
  assert.equal(available(inv, 'a'), 2);
  assert.throws(() => reserve(inv, 'a', 3));
  assert.equal(available(inv, 'a'), 2, 'failed reserve changes nothing');
  release(inv, 'a', 1);
  assert.equal(available(inv, 'a'), 3);
  assert.throws(() => release(inv, 'a', 5));
  restock(inv, 'a', 4);
  assert.equal(available(inv, 'a'), 7);
  reserve(inv, 'a', 7);
  assert.equal(available(inv, 'a'), 0);
});
test('oracle: validation and other skus', () => {
  const inv = createInventory({ a: 2, b: 1 });
  for (const q of [0, -1, 1.5, '1']) assert.throws(() => reserve(inv, 'a', q), String(q));
  assert.throws(() => reserve(inv, 'none', 1));
  assert.throws(() => release(inv, 'b', 1));
  reserve(inv, 'a', 2);
  assert.equal(available(inv, 'b'), 1);
});
