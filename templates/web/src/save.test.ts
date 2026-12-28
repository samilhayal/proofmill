import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSave } from './save.ts';

const isNumber = (v: unknown): v is number => typeof v === 'number';
function memory(start: Record<string, string> = {}) {
  const data = { ...start };
  return { getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => { data[k] = v; } };
}

test('a stored value comes back', () => {
  const s = createSave('k', 1, isNumber, memory());
  assert.equal(s.load(0), 0);
  assert.equal(s.store(5), true);
  assert.equal(s.load(0), 5);
});

test('broken, old or wrong-typed data falls back', () => {
  for (const k of ['{', '{"version":0,"value":5}', '{"version":1,"value":"5"}', 'null']) {
    assert.equal(createSave('k', 1, isNumber, memory({ k })).load(7), 7);
  }
});

test('a browser that refuses to store is reported, not thrown', () => {
  const refuses = { getItem: () => null, setItem: () => { throw new Error('full'); } };
  assert.equal(createSave('k', 1, isNumber, refuses).store(1), false);
});
