// Context layer: repo map, tool-less review prompt, token alarm, CLI isolation.
// No model is called.

import './fake-clis.ts';
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { buildRepoMap, signaturesOf } from '../src/context/repomap.ts';
import { buildPack } from '../src/context/pack.ts';
import { tokenAlarm } from '../src/router/budget.ts';
import { runReview } from '../src/engine/review.ts';
import { codexAdapter, CODEX_DISABLED_FEATURES } from '../src/agents/codex.ts';
import { claudeAdapter } from '../src/agents/claude.ts';

const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));

function repo(files: Record<string, string>): { dir: string; g: (...a: string[]) => void } {
  const dir = tmp('proofmill-ctx-');
  const g = (...a: string[]) => { spawnSync('git', a, { cwd: dir, encoding: 'utf8' }); };
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  for (const [f, c] of Object.entries(files)) writeFileSync(path.join(dir, f), c);
  g('add', '.'); g('commit', '-qm', 'init');
  return { dir, g };
}

test('signatures: exports, classes with methods, data shapes with their fields; not control flow', () => {
  const src = [
    'export interface Shape {', '  enum?: string[];', '}',
    'export class Cart {', '  total(xs: number[]): number {', '    if (xs.length) {', '    }', '  }', '}',
    'function helper(a) {', '}',
    'const x = 1;',
  ].join('\n');
  const sigs = signaturesOf(src);
  assert.deepEqual(sigs, ['1: export interface Shape', '    enum?: string[];', '    }', '4: export class Cart', '5:   total(xs: number[]): number', '10: function helper(a)']);
});

test('repo map puts changed files first and stays within its cap', () => {
  const files: Record<string, string> = { 'z_changed.ts': 'export function hot() {}\n' };
  for (let i = 0; i < 60; i++) files[`a${i}.ts`] = Array.from({ length: 20 }, (_, j) => `export function f${i}_${j}() {}`).join('\n');
  const { dir } = repo(files);
  try {
    const m = buildRepoMap({ cwd: dir, priority: ['z_changed.ts'], maxTokens: 800 });
    assert.ok(m.text.startsWith('z_changed.ts\n  1: export function hot()'));
    assert.equal(m.truncated, true);
    assert.ok(Math.ceil(m.text.length / 4) <= 820);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pack can be limited to a subset of paths for review in parts', () => {
  const { dir } = repo({ 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 1;\n' });
  try {
    writeFileSync(path.join(dir, 'a.ts'), 'export const a = 2;\n');
    writeFileSync(path.join(dir, 'b.ts'), 'export const b = 2;\n');
    assert.deepEqual(buildPack({ cwd: dir, request: 'x', paths: ['b.ts'] }).changedFiles, ['b.ts']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('review dry run builds a tool-less prompt and calls no model', async () => {
  const { dir } = repo({ 'cart.ts': 'export function total(xs) { return 0; }\n' });
  try {
    writeFileSync(path.join(dir, 'cart.ts'), 'export function total(xs) { return xs.length; }\n');
    const r = await runReview({ cwd: dir, request: 'Sepet toplamı', dryRun: true });
    assert.equal(r.ok, true);
    assert.match(r.summary, /dry run: 1 changed files/);
    assert.match(r.chosen ?? '', /factory_self_review/);
    assert.ok((r.promptTokens ?? 0) > 0 && (r.promptTokens ?? 0) < 30_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('review refuses an oversized prompt and asks for parts', async () => {
  const { dir } = repo({ 'big.ts': 'export const a = 1;\n' });
  try {
    writeFileSync(path.join(dir, 'big.ts'), Array.from({ length: 3000 }, (_, i) => `export const v${i} = ${i};`).join('\n'));
    const r = await runReview({ cwd: dir, request: 'x', maxPromptTokens: 2_000 });
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /review in parts with --paths/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('token alarm fires when the agent explored far beyond the pack', () => {
  assert.equal(tokenAlarm('codex', 17_000, 40_000), undefined);
  assert.match(tokenAlarm('codex', 17_000, 476_254) ?? '', /explored beyond the pack/);
});

test('codex calls ignore the user config and switch off MCP-bearing features', (t) => {
  let inv;
  try {
    inv = codexAdapter('codex', 'C:/h/.codex').build({ prompt: 'x', cwd: '.', mode: 'read', timeoutMs: 1, model: 'gpt-6.2-sol' }, os.tmpdir());
  } catch (e) {
    if (/CLI not found/.test((e as Error).message)) return t.skip('codex not installed');
    throw e;
  }
  assert.ok(inv.args.includes('--ignore-user-config'));
  for (const f of ['apps', 'plugins', 'hooks', 'computer_use', 'browser_use']) assert.ok(CODEX_DISABLED_FEATURES.includes(f));
  assert.throws(() => codexAdapter('codex', 'C:/h').build({ prompt: 'x', cwd: '.', mode: 'read', timeoutMs: 1 }, os.tmpdir()), /model is required/);
});

test('claude calls skip user settings (hooks, plugins)', (t) => {
  let inv;
  try {
    inv = claudeAdapter().build({ prompt: 'x', cwd: '.', mode: 'read', timeoutMs: 1 }, os.tmpdir());
  } catch (e) {
    if (/CLI not found/.test((e as Error).message)) return t.skip('claude not installed');
    throw e;
  }
  assert.ok(inv.args.includes('--safe-mode'));
  assert.ok(!inv.args.includes('--setting-sources'));
});


test('the helper binary is pinned: missing → undefined, swapped → refused', async () => {
  const { toolPath, loadTools } = await import('../src/tools/bin.ts');
  const tools = loadTools();
  const dir = tmp('proofmill-bin-');
  try {
    assert.equal(toolPath('ast-grep', dir, tools), undefined);
    writeFileSync(path.join(dir, tools['ast-grep'].exe), 'not the real one');
    assert.throws(() => toolPath('ast-grep', dir, tools), /does not match the pin/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the installed helper matches its pin (skipped when not installed)', async (t) => {
  const { toolPath } = await import('../src/tools/bin.ts');
  const sg = toolPath('ast-grep');
  if (!sg) return t.skip('tools/bin not installed');
  assert.match(spawnSync(sg, ['--version'], { encoding: 'utf8' }).stdout, /ast-grep 0\.51\.4/);
});

test('call sites via ast-grep: real calls only, not comments, strings or look-alike words', async (t) => {
  const { toolPath } = await import('../src/tools/bin.ts');
  if (!toolPath('ast-grep')) return t.skip('ast-grep not installed');
  const { astCallSites } = await import('../src/context/pack.ts');
  const { dir } = repo({
    'a.ts': 'export function charge(x: number) { return x; }\n',
    'b.ts': '// charge(1) in a comment\nconst s = "charge(2)";\nimport { charge } from "./a";\ncharge(3);\napi.charge(4);\nrecharge(5);\n',
    'notes.md': 'call charge(6) here\n',
  });
  try {
    assert.deepEqual(astCallSites(dir, 'charge'), ['b.ts:4:charge(3);', 'b.ts:5:api.charge(4);']);
    assert.deepEqual(astCallSites(dir, 'not an ident'), []);
    writeFileSync(path.join(dir, 'a.ts'), 'export function charge(x: number) { return x * 2; }\n');
    const pack = buildPack({ cwd: dir, request: 'x' });
    assert.match(pack.text, /## charge \(calls, AST\)\nb\.ts:4:charge\(3\);/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('node:test output: one line on pass, failing test name + location + assertion on fail', async () => {
  const { runCompact } = await import('../src/tools/output.ts');
  const dir = tmp('proofmill-nt-');
  try {
    writeFileSync(path.join(dir, 'ok.test.mjs'), "import {test} from 'node:test';\nfor (let i = 0; i < 40; i++) test('ok ' + i, () => {});\n");
    const pass = runCompact(process.execPath, ['--test'], { cwd: dir });
    assert.equal(pass.exitCode, 0);
    assert.equal(pass.text, 'node:test PASS · tests 40 · pass 40 · fail 0');

    writeFileSync(path.join(dir, 'bad.test.mjs'), "import {test} from 'node:test';\nimport assert from 'node:assert/strict';\ntest('sepet toplamı', () => { assert.equal(1 + 1, 3); });\n");
    const fail = runCompact(process.execPath, ['--test'], { cwd: dir });
    assert.equal(fail.exitCode, 1, 'exit code is the runner\'s own');
    assert.match(fail.text, /^node:test FAIL · tests 41 · pass 40 · fail 1/);
    assert.match(fail.text, /sepet toplamı/);
    assert.match(fail.text, /bad\.test\.mjs:3/);
    assert.match(fail.text, /actual: 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows shims: npm runs without a shell; unsafe args never reach a shell', async () => {
  const { resolveInvocation } = await import('../src/tools/output.ts');
  if (process.platform !== 'win32') return;
  const npm = resolveInvocation('npm', ['test']);
  assert.equal(npm.shell, false);
  assert.equal(npm.file, process.execPath);
  assert.throws(() => resolveInvocation('pnpm', ['test', '& calc']), /refusing to pass argument/);
  assert.equal(resolveInvocation('pnpm', ['run', 'build']).shell, true);
});
