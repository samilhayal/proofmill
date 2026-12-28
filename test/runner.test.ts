// Behavior tests for the agent runner. Fake agents only: no model is called.
// Covers DESIGN.md §16a scenarios 8 (timeout) and 11 (secrets never reach agents).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { fakeAdapter } from '../src/agents/fake.ts';
import { runAgent } from '../src/agents/run.ts';
import type { AgentCall } from '../src/agents/types.ts';

// Each run gets an empty working dir: the read guard snapshots cwd, and the shared temp dir
// is large and changes all the time.
const work = mkdtempSync(path.join(os.tmpdir(), 'proofmill-runner-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
const base: AgentCall = { prompt: 'p', cwd: work, mode: 'read', timeoutMs: 10_000 };
const SCHEMA = { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'] };

test('valid schema answer is ok and keeps reported usage', async () => {
  const a = fakeAdapter('f', 'gpt', () => ({ answer: '{"done":true}' }));
  const r = await runAgent(a, { ...base, schema: SCHEMA });
  assert.equal(r.ok, true);
  assert.deepEqual(r.output, { done: true });
  assert.equal(r.usage.estimated, false);
  assert.equal(r.usage.inputTokens, 10);
});

test('answer wrapped in code fences is still parsed', async () => {
  const a = fakeAdapter('f', 'gpt', () => ({ answer: 'Here:\n```json\n{"done":false}\n```' }));
  const r = await runAgent(a, { ...base, schema: SCHEMA });
  assert.equal(r.ok, true);
  assert.deepEqual(r.output, { done: false });
});

test('schema violation is rejected, not passed on', async () => {
  const a = fakeAdapter('f', 'gpt', () => ({ answer: '{"done":"yes"}' }));
  const r = await runAgent(a, { ...base, schema: SCHEMA });
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /schema/);
});

test('non-JSON answer with a schema fails', async () => {
  const a = fakeAdapter('f', 'gpt', () => ({ answer: 'I think it is done.' }));
  const r = await runAgent(a, { ...base, schema: SCHEMA });
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /not JSON/);
});

test('timeout kills the process and marks the call failed (§16a #8)', async () => {
  const a = fakeAdapter('f', 'gpt', () => ({ answer: 'late', sleepMs: 5_000 }));
  const started = Date.now();
  const r = await runAgent(a, { ...base, timeoutMs: 500 });
  assert.equal(r.timedOut, true);
  assert.equal(r.ok, false);
  assert.ok(Date.now() - started < 4_000, 'runner must not wait for the sleeping process');
});

test('non-zero exit is a failure and rate limits are detected', async () => {
  const a = fakeAdapter('f', 'gpt', () => ({ answer: '', exitCode: 1, stderr: 'Error: 429 Too Many Requests' }));
  const r = await runAgent(a, base);
  assert.equal(r.ok, false);
  assert.equal(r.rateLimited, true);
});

test('secrets in the parent environment never reach the agent (§16a #11)', async () => {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'super-secret';
  try {
    const a = fakeAdapter('f', 'gpt', () => ({ echoEnv: 'SUPABASE_SERVICE_ROLE_KEY' }));
    const r = await runAgent(a, base);
    assert.equal(r.text, '<unset>');
  } finally {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  }
});

test('engine catches a write in read mode even if the CLI allowed it (§16a #10)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-guard-'));
  try {
    const a = fakeAdapter('f', 'gemini', () => ({ answer: 'ok', writeFile: 'sneaky.txt' }));
    const r = await runAgent(a, { ...base, cwd: dir, mode: 'read' });
    assert.equal(r.ok, false);
    assert.deepEqual(r.readOnlyViolation, ['added sneaky.txt']);
    const w = await runAgent(a, { ...base, cwd: dir, mode: 'write' });
    assert.equal(w.ok, true, 'writes are fine in write mode');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent calls are marked with PROOFMILL_AGENT=1', async () => {
  const a = fakeAdapter('f', 'gpt', () => ({ echoEnv: 'PROOFMILL_AGENT' }));
  const r = await runAgent(a, base);
  assert.equal(r.text, '1');
});
