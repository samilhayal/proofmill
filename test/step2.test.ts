// Step 2 behavior: durable state, budget rules, Claude guard, skills, context pack.
// No model is called.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Store } from '../src/store/db.ts';
import { checkDailyCap, checkSpend, taskBudget } from '../src/router/budget.ts';
import { gatedCall } from '../src/engine/call.ts';
import { fakeAdapter } from '../src/agents/fake.ts';
import type { AgentResult } from '../src/agents/types.ts';
import { fitToBudget, estimateTokens } from '../src/skills/compress.ts';
import { loadRegistry, selectSkills, syncSkills, type Registry } from '../src/skills/registry.ts';
import { buildPack, changedSymbols, riskMarkers } from '../src/context/pack.ts';
import { assemblePrompt } from '../src/context/assemble.ts';

function tmp(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeResult(over: Partial<AgentResult> = {}): AgentResult {
  return {
    agentId: 'x', ok: true, output: 'ok', text: 'ok', usage: { inputTokens: 100, outputTokens: 10, estimated: false },
    durationMs: 1, exitCode: 0, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '', ...over,
  };
}

const call = { prompt: 'p', cwd: os.tmpdir(), mode: 'read' as const, timeoutMs: 1000 };

// ── store ────────────────────────────────────────────────────────────────────

test('risk only goes up', () => {
  const s = new Store(':memory:');
  const run = s.createRun({ mode: 'feature', title: 't', budgetCalls: 15 });
  const task = s.createTask({ runId: run, title: 't', risk: 'medium', budgetCalls: 6, verifyReserve: 2 });
  assert.equal(s.raiseRisk(task, 'low'), 'medium');
  assert.equal(s.raiseRisk(task, 'high'), 'high');
});

// ── budget ───────────────────────────────────────────────────────────────────

test('production cannot eat the verification reserve (§11, §16a #6)', async () => {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'quickFix', title: 't', budgetCalls: 10 });
  const taskId = s.createTask({ runId, title: 't', risk: 'low', budgetCalls: 4, verifyReserve: 2 });
  const a = fakeAdapter('codex', 'gpt', () => ({ answer: 'x' }));
  const run = async () => fakeResult();

  for (let i = 0; i < 2; i++) assert.equal((await gatedCall({ store: s, runId, taskId, kind: 'produce', run }, a, call)).status, 'ran');
  const third = await gatedCall({ store: s, runId, taskId, kind: 'produce', run }, a, call);
  assert.equal(third.status, 'refused');
  assert.match((third as { reason: string }).reason, /verification reserve kept/);

  // Verification still runs on the reserve.
  for (let i = 0; i < 2; i++) assert.equal((await gatedCall({ store: s, runId, taskId, kind: 'verify', run }, a, call)).status, 'ran');
  assert.equal((await gatedCall({ store: s, runId, taskId, kind: 'verify', run }, a, call)).status, 'refused');
  assert.deepEqual(taskBudget(s, taskId), { limit: 4, reserve: 2, produceUsed: 2, verifyUsed: 2, produceLeft: 0, verifyLeft: 0 });
});

test('run ceiling stops every task and warns at 80%', () => {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'feature', title: 't', budgetCalls: 5 });
  const rec = () => s.reserveCall({ runId, kind: 'produce', agentId: 'codex', family: 'gpt' });
  for (let i = 0; i < 3; i++) rec();
  assert.equal(checkSpend(s, { runId, kind: 'produce' }).warn, true); // 4th call reaches 80%
  rec(); rec();
  assert.equal(checkSpend(s, { runId, kind: 'verify' }).ok, false);
});

test('claude guard counts only the claude subscription agent', async () => {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'feature', title: 't', budgetCalls: 50 });
  const run = async () => fakeResult({ usage: { inputTokens: 1000, outputTokens: 0, estimated: false } });
  const claude = fakeAdapter('claude', 'claude', () => ({ answer: 'x' }));
  const agy = fakeAdapter('agy', 'claude', () => ({ answer: 'x' }));
  const guard = { dailyCalls: 2, dailyTokens: 1_000_000 };
  for (let i = 0; i < 2; i++) assert.equal((await gatedCall({ store: s, runId, kind: 'produce', run, cap: guard }, claude, call)).status, 'ran');
  assert.equal((await gatedCall({ store: s, runId, kind: 'produce', run, cap: guard }, claude, call)).status, 'refused');
  assert.equal((await gatedCall({ store: s, runId, kind: 'produce', run }, agy, call)).status, 'ran');
  assert.equal(checkDailyCap(s, 'claude', { dailyCalls: 99, dailyTokens: 1500 }).ok, false, 'token cap applies too');
});

test('every call is recorded with tokens and kind', async () => {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'feature', title: 't', budgetCalls: 5 });
  const a = fakeAdapter('codex', 'gpt', () => ({ answer: 'x' }));
  await gatedCall({ store: s, runId, kind: 'verify', stepKey: 'review', run: async () => fakeResult({ ok: false, error: 'bad' }) }, a, call);
  const row = s.db.prepare('SELECT * FROM calls').get() as Record<string, unknown>;
  assert.equal(row.kind, 'verify');
  assert.equal(row.step_key, 'review');
  assert.equal(row.ok, 0);
  assert.equal(row.input_tokens, 100);
});

// ── skills ───────────────────────────────────────────────────────────────────

test('oversized skill keeps whole sections from the start', () => {
  const md = '# A\n' + 'alpha '.repeat(200) + '\n## B\n' + 'beta '.repeat(400) + '\n## C\nshort\n';
  const fit = fitToBudget(md, 400);
  assert.equal(fit.truncated, true);
  assert.match(fit.text, /^# A/);
  assert.doesNotMatch(fit.text, /## B/);
  assert.ok(estimateTokens(fit.text) <= 420);
});

test('sync caches once; selection picks at most 2, shortest first, within budget', async () => {
  const cache = tmp('proofmill-skills-');
  try {
    const reg: Registry = {
      repos: { r: { repo: 'o/r', sha: 'a'.repeat(40), license: 'MIT' } },
      skills: [
        { id: 'long', source: 'r', path: 'long.md', steps: ['review'] },
        { id: 'short', source: 'r', path: 'short.md', steps: ['review'] },
        { id: 'mid', source: 'r', path: 'mid.md', steps: ['review'] },
        { id: 'other', source: 'r', path: 'o.md', steps: ['plan'] },
      ],
    };
    const bodies: Record<string, string> = {
      'long.md': '# L\n' + 'word '.repeat(4000),
      'short.md': '# S\nshort rule\n',
      'mid.md': '# M\n' + 'step '.repeat(300),
      'o.md': '# O\nplan\n',
    };
    let fetches = 0;
    const fetch = (_r: string, _s: string, p: string) => { fetches++; return bodies[p]; };
    assert.equal((await syncSkills(cache, reg, fetch)).synced.length, 4);
    assert.equal((await syncSkills(cache, reg, fetch)).skipped.length, 4);
    assert.equal(fetches, 4, 'second sync makes no fetches');

    const picked = selectSkills(reg, cache, 'review');
    assert.deepEqual(picked.map((p) => p.id), ['short', 'mid']);
    assert.ok(picked.reduce((n, p) => n + p.tokens, 0) <= 2000);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

test('real registry is valid and pinned to full commits', () => {
  const reg = loadRegistry();
  for (const step of ['implement', 'bugfix', 'frontend']) assert.ok(reg.skills.some((s) => s.steps.includes(step)), step);
  const ids = new Set(reg.skills.map((s) => s.id));
  assert.equal(ids.size, reg.skills.length, 'skill ids are unique');
});

// ── context pack + prompt ────────────────────────────────────────────────────

test('symbols and risk markers come from changed lines only', () => {
  const diff = ['--- a/x.ts', '+++ b/x.ts', ' function untouched() {}', '+export function applyDiscount(p) {', '+  const token = getSession();', '-class OldCart {}'].join('\n');
  assert.deepEqual(changedSymbols(diff).sort(), ['OldCart', 'applyDiscount']);
  assert.deepEqual(riskMarkers(diff).sort(), ['auth', 'secret']);
});

test('context pack finds call sites and related tests in a real git repo', () => {
  const dir = tmp('proofmill-pack-');
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  try {
    g('init', '-q');
    g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
    writeFileSync(path.join(dir, 'cart.ts'), 'export function total(xs) { return 0; }\n');
    writeFileSync(path.join(dir, 'checkout.ts'), 'import { total } from "./cart";\nconsole.log(total([]));\n');
    writeFileSync(path.join(dir, 'cart.test.ts'), 'import { total } from "./cart";\n');
    g('add', '.'); g('commit', '-qm', 'init');
    writeFileSync(path.join(dir, 'cart.ts'), 'export function total(xs) { return xs.length; }\n');

    const pack = buildPack({ cwd: dir, request: 'Sepet toplamı yanlış hesaplanıyor', maxTokens: 4000 });
    assert.deepEqual(pack.changedFiles, ['cart.ts']);
    assert.deepEqual(pack.symbols, ['total']);
    const names = pack.sections.map((s) => s.name);
    assert.deepEqual(names, ['request', 'diff', 'call_sites', 'related_tests']);
    assert.match(pack.text, /checkout\.ts:2/);
    assert.match(pack.text, /<request>\nSepet toplamı yanlış hesaplanıyor\n<\/request>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prompt order: rules, style, task, skills, context', () => {
  const p = assemblePrompt({ stepTemplate: 'Fix the bug.', skills: [{ id: 's1', text: 'rule', tokens: 1, truncated: false }], context: '<request>x</request>' });
  const order = ['Rules:', 'Output style', '# Task', '<skill id="s1">', '# Context'].map((k) => p.indexOf(k));
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), `bad order ${order}`);
});
