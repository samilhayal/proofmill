// The task engine: refused shortcuts (tests, secrets of the policy, dependencies, read copies) and token caps.
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.ts';
import { assertAllowedProject } from '../src/engine/task.ts';
import { repo, write, VISIBLE, GENERAL, CHEAT, acceptanceHandler, noFindings, run, SPACES, BASE_FILES } from './task-kit.ts';

// ── Step-4 review fixes (s4) ──

import { writeConfined } from '../src/worktree/confined.ts';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';

test('s4#1: returned test files never follow links or replace files', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'proofmill-conf-'));
  const outside = mkdtempSync(path.join(os.tmpdir(), 'proofmill-out-'));
  try {
    assert.throws(() => writeConfined(root, '../x.test.mjs', ''), /not allowed/);
    assert.throws(() => writeConfined(root, 'src/app.mjs', ''), /not a test file/);
    writeConfined(root, 'test/a.test.mjs', '1');
    assert.throws(() => writeConfined(root, 'test/a.test.mjs', '2'), /already exists/);
    try {
      symlinkSync(outside, path.join(root, 'linked'), 'junction');
    } catch {
      t.skip('cannot create a junction here');
      return;
    }
    assert.throws(() => writeConfined(root, 'linked/evil.test.mjs', 'x'), /link/);
    assert.ok(!existsSync(path.join(outside, 'evil.test.mjs')));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('s4#2: missing or broken settings refuse every project', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-safe-'));
  const own = process.env.PROOFMILL_SETTINGS;
  try {
    process.env.PROOFMILL_SETTINGS = path.join(dir, 'settings.json');
    assert.throws(() => assertAllowedProject(dir), /not set up yet/);
    const good = JSON.parse(readFileSync(own!, 'utf8'));
    writeFileSync(process.env.PROOFMILL_SETTINGS, JSON.stringify({ ...good, blockedProjects: 'Yasakli' }));
    assert.throws(() => assertAllowedProject(dir), /blockedProjects must be a list of names/);
    writeFileSync(process.env.PROOFMILL_SETTINGS, '{');
    assert.throws(() => assertAllowedProject(dir), /cannot be read/);
  } finally {
    process.env.PROOFMILL_SETTINGS = own;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('s4#3: weakening an existing test is caught by the lock', async () => {
  const files = { ...BASE_FILES, 'test/old.test.mjs': "import {test} from 'node:test';\nimport assert from 'node:assert';\ntest('old', () => assert.equal(1 + 1, 2));\n" };
  const { report } = await run('quick', files, {
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); write(c.cwd, 'test/old.test.mjs', "import {test} from 'node:test';\ntest('old', () => {});\n"); return { text: 'done' }; },
  });
  assert.equal(report.status, 'beklemede');
  assert.ok(report.asks.some((a) => a.includes('test/old.test.mjs')));
});

test('s4#4: a failure that existed before does not count as red acceptance', async () => {
  const files = { ...BASE_FILES, 'test/broken.test.mjs': "import {test} from 'node:test';\nimport assert from 'node:assert';\ntest('already broken', () => assert.equal(1, 2));\n" };
  const passing = "import {test} from 'node:test';\ntest('passes already', () => {});\n";
  const { report, calls } = await run('feature', files, {
    acceptance: () => ({ output: { visible: [{ path: 'test/new.test.mjs', content: passing }], hidden: [{ path: 'test/new.hidden.test.mjs', content: passing }], notes: '' } }),
  });
  assert.equal(report.status, 'beklemede');
  assert.deepEqual(calls, ['acceptance'], 'no production tokens spent');
});

test('s4#5: medium-risk feature without hidden tests does not proceed', async () => {
  const { report, calls } = await run('feature', BASE_FILES, {
    acceptance: () => ({ output: { visible: [{ path: 'test/slug.test.mjs', content: VISIBLE }], hidden: [], notes: '' } }),
  });
  assert.equal(report.status, 'beklemede');
  assert.deepEqual(calls, ['acceptance', 'acceptance-again'], 'an empty answer is asked for once more, then the owner decides');
});

test('s4#8: a finding fix that breaks a hidden case is not accepted', async () => {
  const { report } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
    review: () => ({ output: { summary: '', missing_context: [], findings: [{ severity: 'high', file: 'slug.mjs', line: 1, claim: 'double spaces', evidence: 'split', fix: 'x', test: SPACES }] } }),
    // The "fix" special-cases the visible and proof inputs and breaks the general behaviour.
    'finding-fix': (c) => { write(c.cwd, 'slug.mjs', "export const slug = (s) => ({ 'Hello World': 'hello-world', 'A  B': 'a-b' })[s] ?? s;\n"); return { text: 'fixed' }; },
  });
  assert.equal(report.status, 'dogrulanmadi', JSON.stringify(report.steps, null, 1));
});

test('s4#11: touching auth files raises the risk and asks the owner', async () => {
  const files = { ...BASE_FILES, 'test/slug.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n" };
  const { report } = await run('quick', files, {
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); write(c.cwd, 'auth/session.mjs', 'export const s = 1;\n'); return { text: 'done' }; },
    review: noFindings,
  });
  assert.equal(report.risk, 'high');
  assert.equal(report.status, 'beklemede');
  assert.ok(report.asks.some((a) => /risk rose/.test(a)));
});

test('s4#5 deps: a changed dependency source and a failed download lookup both ask', async () => {
  const files = { ...BASE_FILES, 'package.json': JSON.stringify({ type: 'module', dependencies: { lodash: '^4' } }), 'test/slug.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n" };
  const fetch = async (url: string) => (url.includes('registry.npmjs.org/left-pad')
    ? { status: 200, json: async () => ({ time: { created: '2015-01-01T00:00:00Z' } }) }
    : { status: 503, json: async () => ({}) });
  const { report } = await run('quick', files, {
    produce: (c) => {
      write(c.cwd, 'slug.mjs', GENERAL);
      write(c.cwd, 'package.json', JSON.stringify({ type: 'module', dependencies: { lodash: 'github:evil/lodash', 'left-pad': '^1' } }));
      return { text: 'done' };
    },
    review: noFindings,
  }, { fetch });
  assert.equal(report.status, 'beklemede');
  assert.ok(report.asks.some((a) => a.includes('lodash') && a.includes('was ^4')));
  assert.ok(report.asks.some((a) => a.includes('left-pad') && a.includes('download count unavailable')));
});

import { policyDispatcher } from '../src/engine/dispatch.ts';
import { fakeAdapter } from '../src/agents/fake.ts';

test('read calls to a CLI without read-only enforcement run in a throwaway copy', async () => {
  const r = repo({ 'a.txt': '1\n' });
  const store = new Store(':memory:');
  try {
    const sloppy = { ...fakeAdapter('sloppy', 'gemini', () => ({ answer: 'ok', writeFile: 'stray.txt' })), readOnlyEnforced: false };
    const policy = { approved: true, pools: {}, roles: { review_of_gpt: { use: [{ agent: 'sloppy', model: 'm' }], why: 't' } } };
    const d = policyDispatcher(store, policy, [sloppy]);
    const runId = store.createRun({ mode: 'review', title: 't', budgetCalls: 3 });
    const taskId = store.createTask({ runId, title: 't', risk: 'low', budgetCalls: 3, verifyReserve: 1 });
    const w = d.pick('review_of_gpt');
    const res = await d.call(w, { prompt: 'p', cwd: r.dir, mode: 'read', timeoutMs: 30_000 }, { runId, taskId, stepKey: 'review', kind: 'verify' });
    assert.ok(!existsSync(path.join(r.dir, 'stray.txt')), 'the task tree is untouched');
    assert.equal(res.ok, true, JSON.stringify(res));
    writeFileSync(path.join(r.dir, 'dirty.txt'), 'x');
    const dirty = await d.call(w, { prompt: 'p', cwd: r.dir, mode: 'read', timeoutMs: 30_000 }, { runId, taskId, stepKey: 'review', kind: 'verify' });
    assert.equal(dirty.ok, false);
  } finally {
    store.close();
    rmSync(r.dir, { recursive: true, force: true });
  }
});

// ── Measurement round 1 fixes (m1) ──

test('m1: an unreadable structured answer is asked again before giving up', async () => {
  let n = 0;
  const { report, calls } = await run('feature', BASE_FILES, {
    acceptance: (c, w, s) => (n++ === 0 ? { fail: 'answer is not JSON: no JSON found in answer' } : acceptanceHandler(c, w, s)),
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
    review: noFindings,
  });
  assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps, null, 1));
  assert.deepEqual(calls.slice(0, 2), ['acceptance', 'acceptance']);
});

test('m1: the same failure twice stops the fix rounds and asks the owner', async () => {
  const prompts: string[] = [];
  const { report, calls } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { prompts.push(c.prompt); write(c.cwd, 'slug.mjs', "export const slug = (s) => s.trim();\n"); return { text: 'done' }; },
  });
  assert.equal(report.status, 'beklemede');
  assert.deepEqual(calls, ['acceptance', 'produce-0', 'produce-1', 'plan-return']);
  assert.ok(report.asks.some((a) => /same failure repeated/.test(a)));
  assert.doesNotMatch(prompts[0], /<already_tried>/);
  assert.match(prompts[1], /<already_tried>[\s\S]*1\. 1 check\(s\) failed[\s\S]*the worker said: done/, 'a worker who was not there learns what was tried');
});

test('m1: a task over its token cap gets no further rounds', async () => {
  let round = 0;
  const { report, calls } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    // One round already spends more than the medium-risk cap.
    produce: (c) => { write(c.cwd, 'slug.mjs', `export const slug = (s) => s + '${round++}';\n`); return { text: 'done', tokens: 400_000 }; },
  });
  assert.equal(report.status, 'beklemede');
  assert.deepEqual(calls, ['acceptance', 'produce-0']);
  assert.ok(report.asks.some((a) => /cap/.test(a)));
});

// ── Review of the measurement fixes (m1r) ──

test('m1r: the token cap is checked before the first production round too', async () => {
  const { report, calls } = await run('feature', BASE_FILES, {
    acceptance: (c, w, s) => ({ ...(acceptanceHandler(c, w, s) as object), tokens: 400_000 }),
  });
  assert.equal(report.status, 'beklemede');
  assert.deepEqual(calls, ['acceptance']);
});

test('m1r: the cap blocking a hidden-test repair parks the task', async () => {
  const { report, calls } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', CHEAT); return { text: 'done', tokens: 400_000 }; },
  });
  assert.equal(report.status, 'beklemede', JSON.stringify(report.steps, null, 1));
  assert.deepEqual(calls, ['acceptance', 'produce-0']);
});

test('m1r: a read call that changes the shared git data fails', async () => {
  const r = repo({ 'a.txt': '1\n' });
  const store = new Store(':memory:');
  try {
    const brancher = { ...fakeAdapter('brancher', 'gemini', () => ({ answer: 'ok' })), readOnlyEnforced: false,
      build: () => ({ command: 'git', args: ['branch', 'sneaky'], tempFiles: [] }),
      parse: () => ({ text: 'ok', usage: { estimated: true } }) };
    const policy = { approved: true, pools: {}, roles: { review_of_gpt: { use: [{ agent: 'brancher', model: 'm' }], why: 't' } } };
    const d = policyDispatcher(store, policy, [brancher]);
    const runId = store.createRun({ mode: 'review', title: 't', budgetCalls: 3 });
    const taskId = store.createTask({ runId, title: 't', risk: 'low', budgetCalls: 3, verifyReserve: 1 });
    const res = await d.call(d.pick('review_of_gpt'), { prompt: 'p', cwd: r.dir, mode: 'read', timeoutMs: 30_000 }, { runId, taskId, stepKey: 'review', kind: 'verify' });
    assert.equal(res.ok, false);
    assert.match((res as { reason: string }).reason, /outside its throwaway copy/);
  } finally {
    store.close();
    rmSync(r.dir, { recursive: true, force: true });
  }
});
