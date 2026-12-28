// The task engine end to end: the main path of each mode.
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { assertAllowedProject } from '../src/engine/task.ts';
import type { CallSite, Worker } from '../src/engine/dispatch.ts';
import { write, GENERAL, CHEAT, acceptanceHandler, noFindings, run, SPACES, IMAGINED, BASE_FILES } from './task-kit.ts';

test('feature: honest work passes visible and hidden tests and review; result is a local branch', async () => {
  const { report, calls, branchFile, worktrees } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'Changed slug.mjs. Ran node --test: tests pass.' }; },
    review: (c) => { assert.match(c.prompt, /<diff>[\s\S]*slug\.mjs[\s\S]*toLowerCase/, 'reviewer sees the change from the original base'); return noFindings(c, {} as Worker, {} as CallSite); },
  });
  assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps, null, 1));
  assert.deepEqual(calls, ['acceptance', 'produce-0', 'review']);
  assert.ok(report.steps.some((s) => s.step === 'final' && s.ok), 'final gates ran in a clean checkout');
  assert.equal(branchFile('slug.mjs'), GENERAL);
  assert.match(branchFile('test/slug.test.mjs'), /hello-world/);
  assert.equal(branchFile('test/slug.hidden.test.mjs'), '', 'hidden tests never enter the repository');
  assert.doesNotMatch(worktrees, /worktrees/, 'the worktree is removed');
});

test('feature: code that special-cases the visible test fails the hidden ones and is not accepted', async () => {
  const { report, calls } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', CHEAT); return { text: 'done' }; },
    review: noFindings,
  });
  assert.equal(report.status, 'dogrulanmadi');
  assert.ok(calls.includes('produce-hidden'));
  assert.ok(!calls.includes('review'), 'no review tokens spent on rejected work');
});

test('feature: editing an acceptance test stops the task and asks the owner', async () => {
  const { report } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'test/slug.test.mjs', "import {test} from 'node:test';\ntest('x', () => {});\n"); return { text: 'done' }; },
  });
  assert.equal(report.status, 'beklemede');
  assert.match(report.steps.map((s) => s.note).join(' '), /test lock broken/);
});

test('feature: a serious finding counts only with a failing test, then is fixed and verified', async () => {
  let fixed = false;
  const { report, calls } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'Changed slug.mjs.' }; },
    review: () => ({ output: { summary: '', missing_context: [], findings: [
      { severity: 'high', file: 'slug.mjs', line: 1, claim: 'double spaces make empty parts', evidence: "split(' ')", fix: 'split on runs of spaces', test: SPACES },
      { severity: 'high', file: 'slug.mjs', line: 1, claim: 'imagined problem', evidence: 'none', fix: '-', test: IMAGINED },
    ] } }),
    'finding-fix': (c) => { fixed = true; write(c.cwd, 'slug.mjs', "export const slug = (s) => s.toLowerCase().split(/ +/).join('-');\n"); return { text: 'fixed' }; },
  });
  assert.ok(fixed);
  assert.deepEqual(calls, ['acceptance', 'produce-0', 'review', 'finding-fix']);
  // The second claim's own test passes; that may mean the test missed the point, so somebody decides.
  assert.equal(report.status, 'beklemede', JSON.stringify(report.steps, null, 1));
  assert.deepEqual(report.findings.map((f) => f.status), ['dogrulandi', 'tespit']);
  assert.deepEqual(report.asks.map((a) => /imagined problem \(the test written to show it passes\)/.test(a)), [true]);
});

test('feature: a hallucinated dependency blocks; a new real one waits for the owner', async () => {
  const { report } = await run('feature', BASE_FILES, {
    acceptance: acceptanceHandler,
    produce: (c) => {
      write(c.cwd, 'slug.mjs', GENERAL);
      write(c.cwd, 'package.json', JSON.stringify({ type: 'module', dependencies: { 'slugify-ultra-pro-x': '^1' } }));
      return { text: 'done' };
    },
    review: noFindings,
  });
  // The fake has no fetch: the registry lookup fails or answers 404; either way it is not accepted silently.
  assert.notEqual(report.status, 'tamamlandi');
});

test('debug: repro must be red, root cause required, revert proof checked', async () => {
  const files = { 'sum.mjs': 'export const sum = (a) => a.reduce((x, y) => x + y, 1);\n', 'package.json': '{"type":"module"}\n' };
  const repro = { test: { path: 'test/sum.test.mjs', content: "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {sum} from '../sum.mjs';\ntest('sum of empty is 0', () => assert.equal(sum([]), 0));\n" }, root_cause: 'sum.mjs:1 reduce starts from 1 instead of 0', evidence: 'initial value 1' };
  const ok = await run('debug', files, {
    repro: () => ({ output: repro }),
    produce: (c) => { write(c.cwd, 'sum.mjs', 'export const sum = (a) => a.reduce((x, y) => x + y, 0);\n'); return { text: 'fixed' }; },
    review: noFindings,
  });
  assert.equal(ok.report.status, 'tamamlandi', JSON.stringify(ok.report.steps, null, 1));
  assert.ok(ok.report.steps.some((s) => s.step === 'revert-proof' && s.ok));

  const noCause = await run('debug', files, { repro: () => ({ output: { ...repro, root_cause: '?' } }) });
  assert.equal(noCause.report.status, 'beklemede');
  assert.deepEqual(noCause.calls, ['repro'], 'no fix call without a root cause');
});

test('quick fix: no acceptance step; producer tests count with the baseline', async () => {
  const files = { ...BASE_FILES, 'test/slug.test.mjs': "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {slug} from '../slug.mjs';\ntest('identity', () => assert.equal(slug('a'), 'a'));\n" };
  const { report, calls } = await run('quick', files, {
    produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; },
    review: noFindings,
  });
  assert.deepEqual(calls, ['produce-0', 'review']);
  assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps, null, 1));
});

test('blocked projects are refused before anything runs', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'Yasakli-'));
  try {
    assert.throws(() => assertAllowedProject(dir), /must not touch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
