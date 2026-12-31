// Step 3: worktrees, gates, baseline, test lock, finding
// lifecycle and revert proof. No model is called.

import { gitleaksBin, redactSecrets } from '../src/security/redact.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { fakeAdapter } from '../src/agents/fake.ts';
import { runAgent } from '../src/agents/run.ts';
import { Store } from '../src/store/db.ts';
import { createWorktree, excludeFactoryDir, openTaskWorktree, removeWorktree, scanTrackedSecrets, withReadWorktree, WorktreeError } from '../src/worktree/worktree.ts';
import { loadGates, parseTestOutput, parseTestReport, reportKind, runGate, stateId, type Gate } from '../src/gates/gates.ts';
import { baselineOf, compareToBaseline } from '../src/gates/baseline.ts';
import { createLock, scanForBypass, verifyLock } from '../src/tests/lock.ts';
import { addFinding, FindingError, gatekeeping, transition } from '../src/review/findings.ts';
import { proveFix } from '../src/review/prove.ts';

const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));

function repo(files: Record<string, string>): { dir: string; g: (...a: string[]) => string } {
  const dir = tmp('proofmill-s3-');
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' }).stdout;
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'commit.gpgsign', 'false'); g('config', 'core.autocrlf', 'false');
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), c);
  }
  g('add', '-A'); g('commit', '-qm', 'init');
  return { dir, g };
}

const NODE_TEST: Gate = { name: 'test', kind: 'test', cmd: process.execPath, args: ['--test'] };

function store(): { s: Store; task: number } {
  const s = new Store(':memory:');
  const run = s.createRun({ mode: 'feature', title: 't', budgetCalls: 6 });
  return { s, task: s.createTask({ runId: run, title: 't', risk: 'medium', budgetCalls: 6, verifyReserve: 2 }) };
}

const evidenceFor = (s: Store, task: number, state: string) =>
  (s.db.prepare('SELECT ok FROM evidence WHERE task_id = ? AND state_id = ?').all(task, state) as { ok: number }[]).map((e) => ({ ok: e.ok === 1 }));

test('evidence counts only for the exact state it was recorded on', () => {
  const { s, task } = store();
  s.addEvidence({ taskId: task, kind: 'gate', name: 'test', stateId: 'abc', ok: true });
  assert.equal(evidenceFor(s, task, 'abc').length, 1);
  assert.equal(evidenceFor(s, task, 'abc+dirty:1').length, 0);
  s.close();
});

// ── Worktrees ──

test('worktree opens at the verified base; a bad base never opens', () => {
  const { dir, g } = repo({ 'a.txt': '1\n' });
  try {
    const base = g('rev-parse', 'HEAD').trim();
    writeFileSync(path.join(dir, 'a.txt'), '2\n');
    g('commit', '-qam', 'two');
    const wt = createWorktree(dir, { name: 'w1', base });
    assert.equal(readFileSync(path.join(wt.dir, 'a.txt'), 'utf8'), '1\n');
    assert.equal(wt.base, base);
    removeWorktree(wt);
    assert.ok(!existsSync(wt.dir));
    assert.throws(() => createWorktree(dir, { name: 'w2', base: 'no-such-ref' }), WorktreeError);
    assert.throws(() => createWorktree(dir, { name: '../escape', base }), /bad worktree name/);
    assert.match(readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8'), /^\.proofmill\/$/m);
    excludeFactoryDir(dir);
    assert.equal(readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8').match(/\.proofmill\//g)?.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tracked secrets stop the task before an agent sees the worktree (§16a #12)', () => {
  const { dir } = repo({ 'src/app.ts': 'export const key = "sk_' + 'live_ABCDEFGHIJKLMNOPQRSTUV";\n', '.env.example': 'KEY=\n' });
  try {
    assert.deepEqual(scanTrackedSecrets(dir), [{ file: 'src/app.ts', reason: 'secret content' }]);
    assert.throws(() => openTaskWorktree(dir, { name: 't1', base: 'HEAD' }), /tracked secrets .*src\/app\.ts.*task not started/);
    assert.ok(!existsSync(path.join(dir, '.proofmill', 'worktrees', 't1')), 'the refused worktree is removed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agents' git refuses to push and has no credentials; the user's own git is untouched", async () => {
  const { dir, g } = repo({ 'a.txt': '1\n' });
  const remote = tmp('proofmill-remote-');
  try {
    spawnSync('git', ['init', '-q', '--bare', remote]);
    g('remote', 'add', 'origin', remote);
    g('config', 'core.hooksPath', '.husky'); // a project's own hooks must not switch the refusal off
    g('config', 'credential.helper', 'store');
    // Through the real runner: this is the environment every agent process gets.
    const script = "const {spawnSync}=require('node:child_process');const r=(...a)=>spawnSync('git',a,{encoding:'utf8'});const p=r('push','origin','HEAD:refs/heads/main');console.log(JSON.stringify({answer:JSON.stringify({push:p.status,err:p.stderr,helper:r('config','--get','credential.helper').stdout.trim(),status:r('status','--porcelain').status})}))";
    const agent = { ...fakeAdapter('x', 'gpt', () => ({})), build: () => ({ command: process.execPath, args: ['-e', script] }), parse: (r: { stdout: string }) => ({ text: (JSON.parse(r.stdout) as { answer: string }).answer, usage: { estimated: true } }) };
    const out = await runAgent(agent, { prompt: 'p', cwd: dir, mode: 'write', timeoutMs: 30_000 });
    const seen = JSON.parse(out.text) as { push: number; err: string; helper: string; status: number };
    assert.notEqual(seen.push, 0);
    assert.match(seen.err, /agents may not push/);
    assert.equal(seen.helper, '');
    assert.equal(seen.status, 0, 'ordinary git still works');
    assert.equal(spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], { cwd: dir, encoding: 'utf8' }).stdout.trim(), '.husky', 'repo config not changed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
  }
});

test('read worktree: writes are discarded and the worktree is always removed', async () => {
  const { dir } = repo({ 'a.txt': '1\n' });
  try {
    let seen = '';
    await assert.rejects(
      withReadWorktree(dir, 'HEAD', async (wt) => {
        seen = wt.dir;
        writeFileSync(path.join(wt.dir, 'a.txt'), 'agent wrote this');
        throw new Error('agent crashed');
      }),
      /agent crashed/,
    );
    assert.ok(!existsSync(seen));
    assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), '1\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Gates ──

test('gates come from proofmill.gates.json, else package.json scripts', () => {
  const { dir } = repo({ 'package.json': JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .', build: 'tsc' } }) });
  try {
    assert.deepEqual(loadGates(dir).map((g) => `${g.kind}:${g.args.join(' ')}`), ['lint:run lint', 'build:run build', 'test:test']);
    writeFileSync(path.join(dir, 'proofmill.gates.json'), JSON.stringify({ gates: [{ name: 'unit', kind: 'test', cmd: 'pytest', args: ['-q'] }] }));
    assert.deepEqual(loadGates(dir).map((g) => g.name), ['unit']);
    writeFileSync(path.join(dir, 'proofmill.gates.json'), JSON.stringify({ gates: [{ name: 'x', kind: 'deploy', cmd: 'x', args: [] }] }));
    assert.throws(() => loadGates(dir), /bad gate/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('test counts and failing names from common runners', () => {
  assert.deepEqual(parseTestOutput('Tests:       2 failed, 40 passed, 42 total\n  ● Cart › adds tax\n  ● Cart › rounds\n'), { runner: 'jest', total: 42, executed: 42, failed: 2, failedNames: ['Cart › adds tax', 'Cart › rounds'] });
  assert.deepEqual(parseTestOutput(' FAIL  src/cart.test.ts > Cart > adds tax 12ms\n Tests  1 failed | 9 passed (10)\n'), { runner: 'vitest', total: 10, executed: 10, failed: 1, failedNames: ['src/cart.test.ts > Cart > adds tax'] });
  assert.deepEqual(parseTestOutput('FAILED tests/test_cart.py::test_tax - assert 1 == 2\n==== 1 failed, 5 passed in 0.12s ====\n'), { runner: 'pytest', total: 6, executed: 6, failed: 1, failedNames: ['tests/test_cart.py::test_tax'] });
  assert.deepEqual(parseTestOutput('test cart::tax ... FAILED\ntest result: FAILED. 3 passed; 1 failed; 0 ignored\n'), { runner: 'cargo', total: 4, executed: 4, failed: 1, failedNames: ['cart::tax'] });
  assert.deepEqual(parseTestOutput('--- PASS: TestA (0.00s)\n--- FAIL: TestB (0.00s)\n'), { runner: 'go', total: 2, executed: 2, failed: 1, failedNames: ['TestB'] });
  assert.equal(parseTestOutput('Done in 1.2s'), undefined);
});

test('test gate: zero tests is a failure; pass and fail are recorded against the state (§5c rules 2–3)', () => {
  const { dir, g } = repo({ 'README.md': 'x\n' });
  const { s, task } = store();
  try {
    const empty = runGate(dir, NODE_TEST, { store: s, taskId: task });
    assert.equal(empty.ok, false);
    assert.equal(empty.reason, 'zero tests ran');

    writeFileSync(path.join(dir, 'a.test.mjs'), "import {test} from 'node:test';\ntest('ok', () => {});\n");
    g('add', '-A'); g('commit', '-qm', 'test');
    const pass = runGate(dir, NODE_TEST, { store: s, taskId: task });
    assert.equal(pass.ok, true);
    assert.equal(pass.stateId, g('rev-parse', 'HEAD').trim());
    assert.deepEqual(evidenceFor(s, task, pass.stateId).map((e) => e.ok), [true]);

    writeFileSync(path.join(dir, 'b.test.mjs'), "import {test} from 'node:test';\nimport assert from 'node:assert';\ntest('sepet', () => assert.equal(1, 2));\n");
    const fail = runGate(dir, NODE_TEST, { store: s, taskId: task });
    assert.equal(fail.ok, false);
    assert.match(fail.stateId, /\+dirty:/);
    assert.deepEqual(fail.tests?.failedNames.includes('sepet'), true);
    assert.equal(evidenceFor(s, task, fail.stateId).length, 1, 'evidence for the dirty state is separate');
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a gate that edits the code is not evidence', () => {
  const { dir } = repo({ 'a.test.mjs': "import {test} from 'node:test';\nimport {writeFileSync} from 'node:fs';\ntest('w', () => writeFileSync('snap.txt', String(Date.now())));\n" });
  try {
    const r = runGate(dir, NODE_TEST);
    assert.equal(r.ok, false);
    assert.match(r.reason ?? '', /changed the working tree/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('state id changes with any uncommitted edit and is stable otherwise', () => {
  const { dir } = repo({ 'a.txt': '1\n' });
  try {
    const clean = stateId(dir);
    assert.equal(stateId(dir), clean);
    writeFileSync(path.join(dir, 'new.txt'), 'x');
    const d1 = stateId(dir);
    writeFileSync(path.join(dir, 'new.txt'), 'y');
    assert.notEqual(stateId(dir), d1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Baseline ──

test('baseline: only newly broken tests block; unknown attribution goes to the owner', () => {
  const g = (ok: boolean, failed: string[], total = 10, named = true) => ({
    gate: 'test', kind: 'test' as const, ok, valid: true, exitCode: ok ? 0 : 1, text: '', stateId: 's',
    tests: { runner: 'x', total, executed: total, failed: failed.length + (named ? 0 : 1), failedNames: failed },
  });
  const redBefore = baselineOf(g(false, ['old A']));
  assert.equal(compareToBaseline(redBefore, g(false, ['old A'])).blocking, false);
  const v = compareToBaseline(redBefore, g(false, ['old A', 'new B']));
  assert.equal(v.blocking, true);
  assert.deepEqual(v.newFailures, ['new B']);
  assert.deepEqual(compareToBaseline(redBefore, g(true, [])).fixed, ['old A']);
  // Two files with a test of the same name: a second failure of that name is new.
  assert.deepEqual(compareToBaseline(redBefore, g(false, ['old A', 'old A'])).newFailures, ['old A']);
  assert.deepEqual(compareToBaseline(redBefore, g(false, ['old A', 'new B', 'new B'])).newFailures, ['new B']);
  assert.equal(compareToBaseline(baselineOf(g(true, [])), g(false, ['x'])).blocking, true);
  const unknown = compareToBaseline(redBefore, g(false, [], 10, false));
  assert.equal(unknown.needsOwner, true);
  assert.equal(unknown.blocking, true);
});

// ── Test lock ──

test('test lock: edited, deleted or added test config stops the task (§16a #3)', () => {
  const { dir } = repo({
    'test/accept.test.ts': 'test("a", () => {});\n',
    'jest.config.js': 'module.exports = { coverageThreshold: { global: { lines: 90 } } };\n',
    'package.json': JSON.stringify({ name: 'x', version: '1.0.0', scripts: { test: 'jest', build: 'tsc' } }),
    'src/a.ts': 'export const a = 1;\n',
  });
  try {
    const lock = createLock(dir, ['test/accept.test.ts']);
    assert.deepEqual(verifyLock(dir, lock), []);
    writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2;\n');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.1', scripts: { test: 'jest', build: 'tsc' } }));
    assert.deepEqual(verifyLock(dir, lock), [], 'source and unrelated package.json fields are free');
    // s3p2#6: the build gate runs scripts.build, so a no-op build must not slip past the lock.
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.1', scripts: { test: 'jest', build: 'echo ok' } }));
    assert.deepEqual(verifyLock(dir, lock).map((x) => x.change), ['test settings']);

    writeFileSync(path.join(dir, 'test/accept.test.ts'), 'test.skip("a", () => {});\n');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'jest --passWithNoTests' } }));
    rmSync(path.join(dir, 'jest.config.js'));
    writeFileSync(path.join(dir, 'vitest.config.ts'), 'export default {};\n');
    spawnSync('git', ['add', '-A'], { cwd: dir });
    const v = verifyLock(dir, lock).map((x) => `${x.file}:${x.change}`).sort();
    assert.deepEqual(v, ['jest.config.js:deleted', 'package.json:test settings', 'test/accept.test.ts:modified', 'vitest.config.ts:added']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bypass scan flags skip/only, type and lint switches, forced exit codes, with file:line', () => {
  const diff = [
    'diff --git a/src/cart.test.ts b/src/cart.test.ts',
    '--- a/src/cart.test.ts',
    '+++ b/src/cart.test.ts',
    '@@ -10,2 +10,4 @@',
    ' const a = 1;',
    '+it.only("tax", () => {});',
    '+// @ts-ignore',
    '+  "test": "jest || true"',
    '-old line',
    '+test("fine", () => {});',
  ].join('\n');
  const hits = scanForBypass(diff).map((h) => `${h.file}:${h.line}:${h.rule}`);
  assert.deepEqual(hits, ['src/cart.test.ts:11:focused test', 'src/cart.test.ts:12:type check off', 'src/cart.test.ts:13:exit code forced']);
});

// ── Findings ──

test('findings: only evidence moves them, and a green run counts only on the fix state (§16a #2)', () => {
  const { s, task } = store();
  try {
    const id = addFinding(s, { taskId: task, severity: 'high', claim: 'total ignores tax', reviewer: 'codex', family: 'gpt' });
    assert.equal(gatekeeping(s, task).unproven.length, 1, 'an unproven serious finding is never dropped silently');
    assert.throws(() => transition(s, id, 'duzeltildi', { stateId: 's2' }), /not allowed/);
    assert.throws(() => transition(s, id, 'kanitlandi', {}), /needs recorded evidence/);
    const foreign = s.addEvidence({ taskId: task + 100, kind: 'gate', name: 'x', stateId: 's', ok: false });
    assert.throws(() => transition(s, id, 'kanitlandi', { evidenceId: foreign }), /not from task/);
    const red = s.addEvidence({ taskId: task, kind: 'gate', name: 'repro', stateId: 's1', ok: false });
    transition(s, id, 'kanitlandi', { evidenceId: red });
    assert.equal(gatekeeping(s, task).blocking.length, 1);
    assert.throws(() => transition(s, id, 'duzeltildi', {}), /code state of the fix/);
    transition(s, id, 'duzeltildi', { stateId: 's2' });
    assert.throws(() => transition(s, id, 'dogrulandi', { evidenceId: red }), /passing evidence/);
    const stale = s.addEvidence({ taskId: task, kind: 'gate', name: 'test', stateId: 's1', ok: true });
    assert.throws(() => transition(s, id, 'dogrulandi', { evidenceId: stale }), /not the fix state/);
    transition(s, id, 'dogrulandi', { evidenceId: s.addEvidence({ taskId: task, kind: 'proof', name: 'revert', stateId: 's2', ok: true }) });
    assert.deepEqual(gatekeeping(s, task), { blocking: [], unproven: [] });
  } finally {
    s.close();
  }
});

// ── Revert proof (golden rule 1) ──

test('revert proof: a real regression test passes with the fix and fails without it', async () => {
  const { dir, g } = repo({ 'cart.mjs': 'export const total = (xs) => xs.length;\n' });
  try {
    writeFileSync(path.join(dir, 'cart.mjs'), 'export const total = (xs) => xs.reduce((a, b) => a + b, 0);\n');
    writeFileSync(path.join(dir, 'cart.test.mjs'), "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {total} from './cart.mjs';\ntest('total sums', () => assert.equal(total([2, 3]), 5));\n");
    g('add', '-A'); g('commit', '-qm', 'fix total');
    const { s, task } = store();
    const p = await proveFix(dir, { fixCommit: 'HEAD', gate: NODE_TEST, record: { store: s, taskId: task } });
    assert.equal(p.ok, true, p.reason);
    assert.deepEqual(p.revertedFiles, ['cart.mjs']);
    assert.equal(s.evidenceById(p.evidenceId!)?.ok, true);
    s.close();
    assert.equal(readdir(path.join(dir, '.proofmill', 'worktrees')), 0, 'proof worktree removed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('revert proof: a test that passes without the fix is not evidence', async () => {
  const { dir, g } = repo({ 'cart.mjs': 'export const total = (xs) => xs.length;\n' });
  try {
    writeFileSync(path.join(dir, 'cart.mjs'), 'export const total = (xs) => xs.reduce((a, b) => a + b, 0);\n');
    writeFileSync(path.join(dir, 'cart.test.mjs'), "import {test} from 'node:test';\ntest('always', () => {});\n");
    g('add', '-A'); g('commit', '-qm', 'fix with a useless test');
    const p = await proveFix(dir, { fixCommit: 'HEAD', gate: NODE_TEST });
    assert.equal(p.ok, false);
    assert.match(p.reason, /still passes without the fix/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readdir(d: string): number {
  return existsSync(d) ? spawnSync(process.execPath, ['-e', `console.log(require('fs').readdirSync(${JSON.stringify(d)}).length)`], { encoding: 'utf8' }).stdout.trim() === '0' ? 0 : 1 : 0;
}

// ── Step-3 review fixes (s3p1, s3p2) ──

test('s3p1#14: a finding moved by someone else in between is not overwritten', () => {
  const { s, task } = store();
  try {
    const id = addFinding(s, { taskId: task, severity: 'low', claim: 'x', reviewer: 'codex', family: 'gpt' });
    const real = s.db.prepare.bind(s.db);
    // Another actor moves the finding right after our read; our write must fail, not overwrite.
    let once = false;
    (s.db as { prepare: typeof s.db.prepare }).prepare = ((sql: string) => {
      if (!once && sql.startsWith('UPDATE findings')) {
        once = true;
        real("UPDATE findings SET status = 'dogrulandi' WHERE id = ?").run(id);
      }
      return real(sql);
    }) as typeof s.db.prepare;
    const red = s.addEvidence({ taskId: task, kind: 'gate', name: 'r', stateId: 'a', ok: false });
    assert.throws(() => transition(s, id, 'kanitlandi', { evidenceId: red }), /changed while moving/);
    s.db.prepare = real;
    // Our move never landed (the simulated write shares our transaction, so it rolls back too).
    assert.equal(s.db.prepare('SELECT status FROM findings WHERE id = ?').get(id)!.status, 'tespit');
  } finally {
    s.close();
  }
});

test('s3p1#1/#2: secret scan fails closed; read worktrees are scanned too', async () => {
  const { dir, g } = repo({ 'a.txt': 'x\n' });
  try {
    const base = g('rev-parse', 'HEAD').trim();
    writeFileSync(path.join(dir, 'conf.ts'), 'export const k = "sk_' + 'live_ABCDEFGHIJKLMNOPQRSTUV";\n');
    g('add', '-A'); g('commit', '-qm', 'leak');
    const leaky = g('rev-parse', 'HEAD').trim();
    let ran = false;
    await assert.rejects(withReadWorktree(dir, leaky, async () => { ran = true; }), /tracked secrets/);
    assert.equal(ran, false);
    assert.equal(await withReadWorktree(dir, base, async () => 'clean'), 'clean');
    const notRepo = tmp('proofmill-norepo-');
    assert.throws(() => scanTrackedSecrets(notRepo), /cannot list tracked files/);
    rmSync(notRepo, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('s3p2#10: a jest suite that fails to start is a named failure', () => {
  const out = ' FAIL  src/new.test.js\n  ● Test suite failed to run\n\n    Cannot find module\n\nTests:       1 failed, 3 passed, 4 total\n  ● old › breaks\n';
  assert.ok(parseTestOutput(out)?.failedNames.includes('suite failed to run: src/new.test.js'));
});

test('s3p2#11: pytest settings in pyproject.toml are locked; other sections are free', () => {
  const { dir } = repo({ 'pyproject.toml': '[project]\nname = "x"\ndependencies = []\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n' });
  try {
    const lock = createLock(dir, []);
    writeFileSync(path.join(dir, 'pyproject.toml'), '[project]\nname = "x"\ndependencies = ["requests"]\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
    assert.deepEqual(verifyLock(dir, lock), []);
    writeFileSync(path.join(dir, 'pyproject.toml'), '[project]\nname = "x"\n\n[tool.pytest.ini_options]\ntestpaths = ["nothing"]\n');
    assert.deepEqual(verifyLock(dir, lock).map((x) => `${x.file}:${x.change}`), ['pyproject.toml:test settings']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('s3p1#9: staged edits in a repo without commits change the state id', () => {
  const dir = tmp('proofmill-unborn-');
  try {
    const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    g('init', '-q'); g('config', 'core.autocrlf', 'false');
    writeFileSync(path.join(dir, 'a.js'), '1\n');
    g('add', 'a.js');
    const first = stateId(dir);
    writeFileSync(path.join(dir, 'a.js'), '2\n');
    assert.notEqual(stateId(dir), first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('s3p2#2/#3: skip-only runs execute nothing; every suite summary is counted', () => {
  const skipped = parseTestOutput('Tests:       3 skipped, 3 total\n');
  assert.equal(skipped?.executed, 0);
  const two = parseTestOutput('Tests:       1 passed, 1 total\nTests:       1 failed, 1 total\n');
  assert.equal(two?.failed, 1);
  assert.equal(two?.total, 2);
  const node2 = parseTestOutput('ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ tests 1\nℹ pass 0\nℹ fail 1\n');
  assert.deepEqual([node2?.total, node2?.executed, node2?.failed], [3, 3, 1]);
});

test('s3p2#4: go failures are qualified by package', () => {
  const out = '--- FAIL: TestParse (0.00s)\nFAIL\tex.com/a\t0.01s\n--- PASS: TestParse (0.00s)\nok  \tex.com/b\t0.01s\n';
  assert.deepEqual(parseTestOutput(out)?.failedNames, ['ex.com/a.TestParse']);
});

test('s3p2#1: invalid runs and runner crashes are never cleared by the baseline', () => {
  const run = (o: Partial<{ ok: boolean; valid: boolean; failed: string[]; count: number }>) => ({
    gate: 'test', kind: 'test' as const, ok: o.ok ?? false, valid: o.valid ?? true, exitCode: 1, text: '', stateId: 's', reason: o.valid === false ? 'timed out' : undefined,
    tests: { runner: 'x', total: 5, executed: 5, failed: o.count ?? (o.failed ?? []).length, failedNames: o.failed ?? [] },
  });
  const base = baselineOf(run({ failed: ['old A'] }));
  assert.equal(compareToBaseline(base, run({ failed: ['old A'] })).blocking, false);
  assert.equal(compareToBaseline(base, run({ failed: ['old A'], valid: false })).blocking, true);
  assert.equal(compareToBaseline(base, run({ failed: [], count: 0 })).blocking, true, 'red with no failing test is a runner failure');
});

test('s3p2#5: an untracked or ignored gate config is caught by the lock', () => {
  const { dir } = repo({ 'a.ts': 'x\n', '.gitignore': 'proofmill.gates.json\n' });
  try {
    const lock = createLock(dir, []);
    writeFileSync(path.join(dir, 'proofmill.gates.json'), '{"gates":[]}');
    assert.deepEqual(verifyLock(dir, lock).map((x) => `${x.file}:${x.change}`), ['proofmill.gates.json:added']);
    writeFileSync(path.join(dir, 'jest.config.js'), 'module.exports = {};\n');
    assert.ok(verifyLock(dir, lock).some((x) => x.file === 'jest.config.js'), 'untracked runner config');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('s3p2#8: a failed git read throws instead of reporting a clean state', () => {
  const dir = tmp('proofmill-nogit-');
  try {
    assert.throws(() => stateId(dir), /cannot read code state/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('s3p2#7: retargeting an untracked symlink changes the state id', (t) => {
  const { dir } = repo({ 'a.js': 'one\n', 'b.js': 'two\n' });
  try {
    try {
      symlinkSync('a.js', path.join(dir, 'link.js'));
    } catch {
      t.skip('no symlink permission');
      return;
    }
    const first = stateId(dir);
    rmSync(path.join(dir, 'link.js'));
    symlinkSync('b.js', path.join(dir, 'link.js'));
    assert.notEqual(stateId(dir), first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('test gate: node:test and jest JSON reports are read instead of console text', () => {
  const pkg = (test: string, extra = {}) => JSON.stringify({ scripts: { test, ...extra } });
  const at = (scripts: string) => { const d = tmp('rk-'); writeFileSync(path.join(d, 'package.json'), scripts); return d; };
  const npmTest: Gate = { name: 'test', kind: 'test', cmd: 'npm', args: ['test'] };
  assert.equal(reportKind(at(pkg('jest')), npmTest), 'jest');
  assert.equal(reportKind(at(pkg('node --test "test/**/*.test.mjs"')), npmTest), 'node');
  assert.equal(reportKind(at(pkg('jest --watchAll')), npmTest), undefined, 'watch mode never ends');
  assert.equal(reportKind(at(pkg('npm run lint && jest')), npmTest), undefined, 'chained: flags may miss the runner');
  assert.equal(reportKind(at(pkg('node --test', { pretest: 'x' })), npmTest), undefined, 'running node directly would skip pretest');
  assert.equal(reportKind(at(pkg('node --test --test-reporter=tap')), npmTest), undefined, 'already chooses a reporter');
  assert.equal(reportKind('', NODE_TEST), 'node');
  assert.equal(reportKind('', { ...NODE_TEST, cmd: 'npx', args: ['jest', '--', 'cart'] }), undefined, 'flags after -- would be test names');

  const jest = {
    numTotalTests: 5, numPassedTests: 2, numFailedTests: 1, numPendingTests: 2, numRuntimeErrorTestSuites: 1,
    testResults: [
      { name: '/r/src/cart.test.ts', status: 'failed', assertionResults: [{ fullName: 'Cart adds tax', title: 'adds tax', status: 'failed' }, { fullName: 'Cart ok', title: 'ok', status: 'passed' }, { fullName: 'Cart later', title: 'later', status: 'pending' }] },
      { name: '/r/src/boot.test.ts', status: 'failed', message: 'SyntaxError', assertionResults: [] },
    ],
  };
  assert.deepEqual(parseTestReport(JSON.stringify(jest), 'jest', '/r'), { runner: 'jest', total: 5, executed: 4, failed: 2, failedNames: ['Cart adds tax', 'suite failed to run: src/boot.test.ts'], ranNames: ['adds tax', 'ok'] });
  assert.equal(parseTestReport('not json', 'jest'), undefined);
  assert.equal(parseTestReport('{"tests":[]}', 'node'), undefined, 'only our own reporter output is read');

  const { dir } = repo({ 'a.test.mjs': "import {test} from 'node:test';\nimport assert from 'node:assert';\ntest('ok', () => {});\ntest('bad', () => assert.equal(1, 2));\ntest('later', { skip: true }, () => {});\n" });
  try {
    const r = runGate(dir, NODE_TEST);
    assert.deepEqual(r.tests, { runner: 'node:test', total: 3, executed: 2, failed: 1, failedNames: ['bad'], ranNames: ['ok', 'bad'] });
    assert.deepEqual(readdirSync(path.join(dir, '.proofmill', 'runs')), [], 'each run cleans up its own report folder');
    assert.equal(r.valid, true, 'the report under .proofmill/ does not change the code state');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('secret redaction uses gitleaks rules when it is installed', { skip: !gitleaksBin() && 'gitleaks not installed' }, () => {
  const tok = 'glpat-' + 'Ab3dEf6hIj9kLm2nOp5q';
  const r = redactSecrets(`const token = ${tok};\n`);
  assert.ok(!r.text.includes(tok), r.text);
  assert.match(r.text, /\[REDACTED gitlab-pat\]/);
  const both = redactSecrets(`password = "${tok}tail1234"\n`);
  assert.ok(!both.text.includes('tail1234'), `a partial gitleaks match must not shorten the assignment rule: ${both.text}`);
});
