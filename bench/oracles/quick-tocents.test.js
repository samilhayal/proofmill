import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCents } from '../src/money.js';

test('oracle: rounds to nearest cent, half up', () => {
  for (const [v, e] of [[1.005, 101], [2.675, 268], [1.015, 102], [0.285, 29], [12.34, 1234], [0, 0], [10, 1000], [19.995, 2000], [8.345, 835]]) assert.equal(toCents(v), e, String(v));
});
