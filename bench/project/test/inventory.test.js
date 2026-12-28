import { test } from 'node:test';
import assert from 'node:assert/strict';
import { available, createInventory, restock } from '../src/inventory.js';

test('restock adds to stock', () => {
  const inv = createInventory({ a: 2 });
  restock(inv, 'a', 3);
  assert.equal(available(inv, 'a'), 5);
});
