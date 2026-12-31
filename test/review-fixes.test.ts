// Regression tests for the Codex review of steps 1–2 (.proofmill/review-steps-1-2.json).
// Each test names the finding it covers. No model is called.

import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { Store } from '../src/store/db.ts';
import { checkSpend } from '../src/router/budget.ts';
import { gatedCall } from '../src/engine/call.ts';
import { fakeAdapter } from '../src/agents/fake.ts';
import { finish, runAgent } from '../src/agents/run.ts';
import { buildAgentEnv, carriesCredential } from '../src/security/env.ts';
import { buildPack } from '../src/context/pack.ts';
import { selectSkills, syncSkills, type Registry } from '../src/skills/registry.ts';
import { diffSnapshots, snapshot } from '../src/security/read-guard.ts';
import { assemblePrompt } from '../src/context/assemble.ts';
import type { AgentResult } from '../src/agents/types.ts';

const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));
const ok = (): AgentResult => ({ agentId: 'x', ok: true, output: 'ok', text: 'ok', usage: { estimated: true }, durationMs: 1, exitCode: 0, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '' });

test('#5 concurrent calls cannot both take the last budget slot', async () => {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'x', title: 'x', budgetCalls: 1 });
  const a = fakeAdapter('codex', 'gpt', () => ({ answer: 'x' }));
  const slow = () => new Promise<AgentResult>((r) => setTimeout(() => r(ok()), 30));
  const call = { prompt: 'p', cwd: os.tmpdir(), mode: 'write' as const, timeoutMs: 1000 };
  const [x, y] = await Promise.all([gatedCall({ store: s, runId, kind: 'produce', run: slow }, a, call), gatedCall({ store: s, runId, kind: 'produce', run: slow }, a, call)]);
  assert.deepEqual([x.status, y.status].sort(), ['ran', 'refused']);
});

test('#5 a call reserved before a crash still counts', () => {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'x', title: 'x', budgetCalls: 1 });
  s.reserveCall({ runId, kind: 'produce', agentId: 'codex', family: 'gpt' }); // never completed
  assert.equal(checkSpend(s, { runId, kind: 'verify' }).ok, false);
});

test('#6 production stops once verification used the whole task budget', () => {
  const s = new Store(':memory:');
  const runId = s.createRun({ mode: 'x', title: 'x', budgetCalls: 10 });
  const taskId = s.createTask({ runId, title: 't', risk: 'low', budgetCalls: 4, verifyReserve: 2 });
  for (let i = 0; i < 4; i++) s.reserveCall({ runId, taskId, kind: 'verify', agentId: 'codex', family: 'gpt' });
  assert.equal(checkSpend(s, { runId, taskId, kind: 'produce' }).ok, false);
});

test('#11 answer text about quotas does not mark a successful call rate-limited', () => {
  const a = fakeAdapter('f', 'gpt', () => ({ answer: 'x' }));
  const r = finish(a, { prompt: 'p', cwd: '.', mode: 'read', timeoutMs: 1 }, { stdout: '{"result":"Review quota exceeded handling.","usage":{"input_tokens":1,"output_tokens":1}}', stderr: '', exitCode: 0, timedOut: false, durationMs: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.rateLimited, false);
});

test('#2 env values carrying credentials are dropped even under an allowed name', () => {
  assert.equal(carriesCredential('https://user:pw@proxy.example'), true);
  assert.equal(carriesCredential('https://api.example/v1?api_key=abc'), true);
  assert.equal(carriesCredential('https://api.anthropic.com'), false);
  const env = buildAgentEnv({ source: { ANTHROPIC_BASE_URL: 'https://u:p@h' }, passthrough: ['ANTHROPIC_BASE_URL'] });
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
});

test('#3 skills are framed as quoted data, not instructions to follow', () => {
  const p = assemblePrompt({ stepTemplate: 't', skills: [{ id: 's', text: 'x', tokens: 1, truncated: false }] });
  assert.match(p, /quoted as data/);
  assert.doesNotMatch(p, /follow where relevant/);
});

test('#1 read call on an adapter without enforced read-only needs a disposable copy', async () => {
  const a = { ...fakeAdapter('agy', 'gemini', () => ({ answer: 'x' })), readOnlyEnforced: false };
  const r = await runAgent(a, { prompt: 'p', cwd: os.tmpdir(), mode: 'read', timeoutMs: 5000 });
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /disposable/);
});

test('#1 a planted git hook is detected by the read guard', () => {
  const dir = tmp('proofmill-hook-');
  try {
    mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
    mkdirSync(path.join(dir, '.git', 'objects'), { recursive: true });
    const before = snapshot(dir);
    writeFileSync(path.join(dir, '.git', 'objects', 'ab'), 'x'); // ignored: git internals
    writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), 'evil');
    assert.deepEqual(diffSnapshots(before, snapshot(dir)), [`added ${path.join('.git', 'hooks', 'pre-commit')}`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#12 #13 pack includes new untracked files, rejects a bad base, keeps the request byte-for-byte', () => {
  const dir = tmp('proofmill-pack2-');
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  try {
    g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
    writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
    g('add', '.'); g('commit', '-qm', 'init');
    writeFileSync(path.join(dir, 'newfile.ts'), 'export function brandNew() { return 1; }\n');
    writeFileSync(path.join(dir, '.gitignore'), 'ignored.ts\n');
    writeFileSync(path.join(dir, 'ignored.ts'), 'secret\n');

    const pack = buildPack({ cwd: dir, request: 'Keep this exactly.  ' });
    assert.ok(pack.changedFiles.includes('newfile.ts'));
    assert.ok(!pack.changedFiles.includes('ignored.ts'));
    assert.ok(pack.symbols.includes('brandNew'));
    assert.match(pack.text, /<request>\nKeep this exactly\.  \n<\/request>/);
    assert.throws(() => buildPack({ cwd: dir, request: 'x', diffBase: 'no-such-ref' }), /not a commit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#14 a cached skill from an old pin is not sent', async () => {
  const cache = tmp('proofmill-stale-');
  try {
    const reg: Registry = { repos: { r: { repo: 'o/r', sha: 'a'.repeat(40), license: 'MIT' } }, skills: [{ id: 's', source: 'r', path: 's.md', steps: ['review'] }] };
    await syncSkills(cache, reg, () => '# S\nold rule\n');
    const moved: Registry = { ...reg, repos: { r: { ...reg.repos.r, sha: 'b'.repeat(40) } } };
    assert.deepEqual(selectSkills(moved, cache, 'review'), []);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

// ── Context-layer review (codex · gpt-6.2-sol · medium, 2026-12-19), one test per finding ──

test('ctx#1: Windows shell path rejects %VAR% and explicit shim paths', async () => {
  if (process.platform !== 'win32') return;
  const { resolveInvocation } = await import('../src/tools/output.ts');
  assert.throws(() => resolveInvocation('pnpm', ['%USERPROFILE%']), /refusing to pass argument/);
  assert.throws(() => resolveInvocation('C:\\x&calc\\pnpm', ['test']), /pass the bare command name/);
});

test('ctx#2: repo map skips symlinks and never copies initializer values', async (t) => {
  const { buildRepoMap, dropInitializer } = await import('../src/context/repomap.ts');
  assert.equal(dropInitializer("export const API_KEY = 'sk-123';"), 'export const API_KEY');
  assert.equal(dropInitializer('export const n: number = 5;'), 'export const n: number');
  assert.equal(dropInitializer('export const f = (a: number) => a;'), 'export const f');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-sym-'));
  const outside = mkdtempSync(path.join(os.tmpdir(), 'proofmill-out-'));
  try {
    writeFileSync(path.join(outside, 'secret.ts'), 'export function leakedOutsideName() {}\n');
    try {
      symlinkSync(path.join(outside, 'secret.ts'), path.join(dir, 'link.ts'));
    } catch {
      return t.skip('symlinks not permitted here');
    }
    spawnSync('git', ['init', '-q'], { cwd: dir });
    const m = buildRepoMap({ cwd: dir });
    assert.doesNotMatch(m.text, /leakedOutsideName/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});


test('ctx#4: an explicit executable path is run directly, never looked up on PATH', async () => {
  const { runCompact } = await import('../src/tools/output.ts');
  const r = runCompact(process.execPath, ['-e', 'console.log("direct")'], { cwd: os.tmpdir() });
  assert.match(r.text, /direct/);
  const missing = runCompact(path.join(os.tmpdir(), 'no-such-dir', 'git'), ['status'], { cwd: os.tmpdir() });
  assert.notEqual(missing.exitCode, 0, 'a missing explicit path fails instead of running PATH git');
});

test('ctx#6: review refuses a pack that does not show the whole change', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-v6-'));
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir });
  try {
    g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
    writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
    g('add', '.'); g('commit', '-qm', 'i');
    writeFileSync(path.join(dir, 'a.ts'), Array.from({ length: 9000 }, (_, i) => `export const v${i} = ${i};`).join('\n'));
    const { runReview } = await import('../src/engine/review.ts');
    const r = await runReview({ cwd: dir, request: 'x', dryRun: true });
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /pack is incomplete \(diff cut by the token cap\)/);
    const partial = await runReview({ cwd: dir, request: 'x', dryRun: true, allowPartial: true });
    assert.equal(partial.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ctx#7: non-ASCII file names survive into the pack and the map', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-v7-'));
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir });
  try {
    g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
    writeFileSync(path.join(dir, 'x.ts'), 'export const x = 1;\n');
    g('add', '.'); g('commit', '-qm', 'i');
    writeFileSync(path.join(dir, 'größe.ts'), 'export function olcum() {}\n');
    const { buildRepoMap } = await import('../src/context/repomap.ts');
    const p = buildPack({ cwd: dir, request: 'x' });
    assert.deepEqual(p.changedFiles, ['größe.ts']);
    assert.match(p.text, /export function olcum/);
    assert.match(buildRepoMap({ cwd: dir }).text, /größe\.ts\n {2}1: export function olcum\(\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


// ── Context-layer review in parts (2026-12-19): part 1 = p1#, part 2 = p2# ──

test('p1#2: a helper swapped after a successful check is refused at its next use', async () => {
  const { toolPath } = await import('../src/tools/bin.ts');
  const { createHash } = await import('node:crypto');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-p12-'));
  try {
    writeFileSync(path.join(dir, 'ast-grep.exe'), 'v1');
    const tools = { 'ast-grep': { exe: 'ast-grep.exe', exeSha256: createHash('sha256').update('v1').digest('hex') } } as never;
    assert.ok(toolPath('ast-grep', dir, tools));
    writeFileSync(path.join(dir, 'ast-grep.exe'), 'v2');
    assert.throws(() => toolPath('ast-grep', dir, tools), /does not match the pin/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('p1#3: a failure diagnostic survives 100 lines of teardown output', async () => {
  const { runCompact } = await import('../src/tools/output.ts');
  const script = 'console.log("AssertionError: total expected 3, actual 2 at cart.ts:12:5"); for (let i = 0; i < 100; i++) console.log("teardown step " + i); process.exit(1);';
  const r = runCompact(process.execPath, ['-e', script], { cwd: os.tmpdir() });
  assert.equal(r.exitCode, 1);
  assert.match(r.text, /AssertionError: total expected 3, actual 2 at cart\.ts:12:5/);
  assert.match(r.text, /teardown step 99/);
  assert.ok(r.text.split('\n').length < 40);
});

test('p1#4: an explicit npm path is refused, not swapped for the bundled npm', async () => {
  if (process.platform !== 'win32') return;
  const { resolveInvocation } = await import('../src/tools/output.ts');
  assert.throws(() => resolveInvocation('D:\\other-node\\npm', ['test']), /pass the bare command name/);
});

test('p1#5: a command that cannot start says why', async () => {
  const { runCompact } = await import('../src/tools/output.ts');
  const r = runCompact(path.join(os.tmpdir(), 'no-such-dir', 'tool'), [], { cwd: os.tmpdir() });
  assert.notEqual(r.exitCode, 0);
  assert.match(r.text, /could not run .*ENOENT/);
});

test('p2#1: credential files and secret values never reach the pack', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-p21-'));
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir });
  try {
    g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
    writeFileSync(path.join(dir, '.env'), 'A=1\n');
    writeFileSync(path.join(dir, 'pay.ts'), 'export const x = 1;\n');
    g('add', '-f', '.'); g('commit', '-qm', 'i');
    writeFileSync(path.join(dir, '.env'), 'STRIPE_SECRET=sk_' + 'live_ABCDEFGHIJKLMNOPQRSTUV\n');
    writeFileSync(path.join(dir, 'pay.ts'), 'export const apiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz0123";\nconst password = "hunter22hunter";\n');
    writeFileSync(path.join(dir, 'id_rsa'), '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n');
    const p = buildPack({ cwd: dir, request: 'x' });
    assert.doesNotMatch(p.text, /sk_live_|sk-proj-abcdef|hunter22|BEGIN OPENSSH/);
    assert.match(p.text, /\[REDACTED api key\]/);
    assert.deepEqual(p.changedFiles, ['pay.ts']);
    assert.ok(p.incomplete.some((s) => /credential files changed but not shown: \.env, id_rsa/.test(s)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('p2#4: a failed git command marks the pack incomplete instead of vanishing', async () => {
  const { gitChecked } = await import('../src/context/pack.ts');
  const fails: string[] = [];
  assert.equal(gitChecked(os.tmpdir(), ['diff', 'definitely-not-a-ref-zz'], fails, 'diff'), '');
  assert.match(fails[0], /^diff failed \(exit \d+\)/);
});

test('p2#5: repo map drops destructuring initializers and parameter defaults', async () => {
  const { dropInitializer, signaturesOf } = await import('../src/context/repomap.ts');
  assert.equal(dropInitializer('export const { key, url } = load("sk-123");'), 'export const { key, url }');
  assert.equal(dropInitializer('export function connect(token = "abc123", n = 5): void'), 'export function connect(token, n): void');
  assert.equal(dropInitializer('export const f = (a: number) => a;'), 'export const f');
  assert.doesNotMatch(signaturesOf('export function c(t = "zzsecret") {}').join('\n'), /zzsecret/);
});

test('p2#6: a partial review reports what the reviewer did not see', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-p26-'));
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir });
  try {
    g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
    writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
    g('add', '.'); g('commit', '-qm', 'i');
    writeFileSync(path.join(dir, 'a.ts'), Array.from({ length: 9000 }, (_, i) => `export const v${i} = ${i};`).join('\n'));
    const { runReview } = await import('../src/engine/review.ts');
    const r = await runReview({ cwd: dir, request: 'x', dryRun: true, allowPartial: true });
    assert.deepEqual(r.incomplete, ['diff cut by the token cap']);
    const p = buildPack({ cwd: dir, request: 'x', maxTokens: 20_000 });
    assert.match(p.text, /<incomplete>\ndiff cut by the token cap\n<\/incomplete>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

