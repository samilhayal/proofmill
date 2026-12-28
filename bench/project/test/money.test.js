import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCents, toCents } from '../src/money.js';

test('formatCents groups thousands', () => {
  assert.equal(formatCents(123456), '1.234,56 TL');
});
test('toCents rounds to cents', () => {
  assert.equal(toCents(12.34), 1234);
});
