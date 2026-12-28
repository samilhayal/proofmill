import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCents } from '../src/money.js';

test('oracle: cents always two digits', () => {
  assert.equal(formatCents(123405), '1.234,05 TL');
  assert.equal(formatCents(5), '0,05 TL');
  assert.equal(formatCents(100), '1,00 TL');
  assert.equal(formatCents(-705), '-7,05 TL');
  assert.equal(formatCents(123456), '1.234,56 TL');
  assert.equal(formatCents(100000000), '1.000.000,00 TL');
});
