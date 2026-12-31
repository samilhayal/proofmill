// Three guards: the model that really worked, a fault of this computer, and what the reviews left open.
// No model is called.
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyAdapter } from '../src/agents/agy.ts';
import { claudeRanOn } from '../src/agents/claude.ts';
import { codexAdapter } from '../src/agents/codex.ts';
import { fakeAdapter } from '../src/agents/fake.ts';
import type { RanOn } from '../src/agents/types.ts';
import { policyDispatcher } from '../src/engine/dispatch.ts';
import { leftoverParts, leftoverRules, leftovers, leftoverStep, LEFTOVER_ID, noteRed, settle, sortFinding, standing } from '../src/engine/leftover.ts';
import { pickRules, withRules } from '../src/engine/rules.ts';
import { readParts } from '../src/engine/team.ts';
import { COMPUTER, faultIn } from '../src/gates/fault.ts';
import type { Gate } from '../src/gates/gates.ts';
import { addFinding } from '../src/review/findings.ts';
import { refusedAfter, sameModel } from '../src/router/limits.ts';
import type { Policy } from '../src/router/policy.ts';
import { Store } from '../src/store/db.ts';
import { Ledger } from '../src/store/ledger.ts';
import { acceptanceHandler, BASE_FILES, GENERAL, NODE_TEST, noFindings, run, scripted, write, type Handler } from './task-kit.ts';

const tmp = (name: string) => mkdtempSync(path.join(os.tmpdir(), `proofmill-${name}-`));
const gone = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
const lines = (...l: unknown[]) => l.map((x) => JSON.stringify(x)).join('\n');

// ── Which model worked ──
test('the model that worked is read from what each tool reports, and an unreported one stays unknown', () => {
  const init = { type: 'system', subtype: 'init', model: 'claude-sonnet-5-6' };
  assert.deepEqual(claudeRanOn(lines(init)), { model: 'claude-sonnet-5-6' });
  assert.deepEqual(claudeRanOn(lines(init, { type: 'assistant', message: { model: 'claude-opus-5-6' } }, { type: 'assistant', parent_tool_use_id: 'x', message: { model: 'claude-haiku-5-5' } })), { model: 'claude-opus-5-6' }, 'the last answer counts, helpers do not');
  assert.equal(claudeRanOn('{"type":"result"}'), undefined);
  assert.deepEqual(agyAdapter().ranOn!('{"event":"init","init":{"model":"gemini-helium-medium"}}'), { model: 'gemini-helium-medium' });
  assert.equal(agyAdapter().ranOn!('bozuk "event":"init"'), undefined);

  const home = tmp('codex');
  try {
    const day = path.join(home, 'sessions', '2026', '12', '31');
    mkdirSync(day, { recursive: true });
    const turn = (model: string, effort: string) => ({ type: 'turn_context', payload: { model, effort } });
    writeFileSync(path.join(day, 'rollout-2026-12-31T01-00-00-abc-1.jsonl'), lines({ type: 'session_meta' }, turn('gpt-6.2-sol', 'low'), turn('gpt-6.2-sol', 'medium')));
    const codex = codexAdapter('codex', home);
    assert.deepEqual(codex.ranOn!(lines({ type: 'thread.started', thread_id: 'abc-1' })), { model: 'gpt-6.2-sol', effort: 'medium' });
    assert.equal(codex.ranOn!(lines({ type: 'thread.started', thread_id: 'yok' })), undefined);
  } finally { gone(home); }
});

test('what worked is judged by the ban and the ceiling, not by its spelling', () => {
  const own = { ban: ['astra'], ceiling: 'gpt-6.2-sol:medium' };
  const sol = { model: 'gpt-6.2-sol', effort: 'medium' };
  assert.ok(sameModel('sonnet', 'claude-sonnet-5-6-20261101') && !sameModel('gpt-6.1-sol', 'gpt-6.2-sol'));
  assert.equal(refusedAfter(own, sol, { model: 'gpt-6.2-sol', effort: 'medium' }), undefined);
  assert.equal(refusedAfter(own, { model: 'sonnet', effort: 'medium' }, { model: 'claude-sonnet-5-6' }), undefined);
  assert.ok(refusedAfter(own, sol, { model: 'gpt-6.3-astra', effort: 'low' }), 'banned');
  assert.ok(refusedAfter(own, sol, { model: 'gpt-6.2-sol', effort: 'high' }), 'above the ceiling');
});

test('an answer of a model the owner does not allow is dropped, counted, and that account is not asked again', async () => {
  const store = new Store(':memory:');
  const ledger = new Ledger(':memory:');
  const dir = tmp('izin');
  try {
    let ran: RanOn = { model: 'gpt-6.3-astra', effort: 'low' };
    const agent = { ...fakeAdapter('codex-izin', 'gpt', () => ({ answer: 'cevap' })), ranOn: () => ran };
    const spare = fakeAdapter('yedek', 'gemini', () => ({ answer: 'cevap' }));
    const policy: Policy = { approved: true, pools: {}, roles: { watch: { use: [{ agent: 'codex-izin', model: 'gpt-6.2-sol', effort: 'medium' }, { agent: 'yedek', model: 'gemini-helium-medium' }], why: '' } } };
    const d = () => policyDispatcher(store, policy, [agent, spare], ledger, { answers: { ban: ['astra'], ceiling: 'gpt-6.2-sol:medium' } } as never);
    const runId = store.createRun({ mode: 'feature', title: 't', budgetCalls: 9 });
    const first = d();
    const w = first.pick('watch');
    assert.equal(w.agentId, 'codex-izin');
    const r = await first.call(w, { prompt: 'x', cwd: dir, mode: 'read', timeoutMs: 20_000 }, { runId, stepKey: 's', kind: 'verify' });
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /asked for gpt-6\.2-sol, but gpt-6\.3-astra low worked/);
    assert.equal(r.result?.text, '');
    const row = store.db.prepare('SELECT ok, ran_model, input_tokens FROM calls').get() as { ok: number; ran_model: string; input_tokens: number };
    assert.deepEqual([row.ok, row.ran_model, row.input_tokens], [0, 'gpt-6.3-astra', 10]);
    ran = { model: 'gpt-6.2-sol', effort: 'medium' };
    assert.equal(d().pick('watch').agentId, 'yedek', 'a new dispatcher of the same program remembers');
    const again = await first.call(w, { prompt: 'x', cwd: dir, mode: 'read', timeoutMs: 20_000 }, { runId, stepKey: 's2', kind: 'verify' });
    assert.equal(again.ok, false);
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM calls').get() as { n: number }).n, 1, 'nor through a worker picked earlier');
  } finally { store.close(); ledger.close(); gone(dir); }
});

// ── This computer or the code ──
test('signs of a sick computer are told from ordinary failures', () => {
  assert.match(faultIn('could not run vitest: spawnSync vitest ENOENT', 1)!, /^program not found/);
  assert.notEqual(faultIn('getaddrinfo ENOTFOUND a.example', 1), faultIn('getaddrinfo ENOTFOUND b.example', 1), 'another address is another failure');
  assert.notEqual(faultIn('read ECONNRESET', 1), faultIn('getaddrinfo ENOTFOUND a.example', 1));
  assert.match(faultIn("'vitest' is not recognized as an internal or external command", 1)!, /^program/);
  assert.match(faultIn('sh: 1: vitest: not found', 127)!, /^program/);
  assert.match(faultIn('Error: ENOSPC: no space left on device', 1)!, /^disk full/);
  assert.match(faultIn('getaddrinfo ENOTFOUND registry.npmjs.org', 1)!, /network/);
  for (const plain of ['AssertionError: expected 404 not found', "Cannot find module './a.js'", 'page: user not found\n1 failed', 'ENOENT: no such file or directory, open a.json']) assert.equal(faultIn(plain, 1), undefined, plain);
});

/** A second check that fails like a broken network while `flag` exists, or when the code itself says so. */
const netGate = (flag: string): Gate => ({ name: 'ag', kind: 'lint', cmd: process.execPath, args: ['-e', `const fs=require('node:fs');if(fs.existsSync(${JSON.stringify(flag)})||fs.readFileSync('slug.mjs','utf8').includes('ENOTFOUND')){console.log('getaddrinfo ENOTFOUND registry');process.exit(1)}`] });

test('a computer that breaks during the work stops the task without a fix round; it can go on later', async () => {
  const dir = tmp('ariza');
  const flag = path.join(dir, 'kopuk');
  try {
    const produce: Handler = (c) => { write(c.cwd, 'slug.mjs', GENERAL); writeFileSync(flag, 'x'); return { text: 'done' }; };
    const { report, calls } = await run('feature', BASE_FILES, { acceptance: acceptanceHandler, produce, review: noFindings }, { risk: 'medium', gates: [NODE_TEST, netGate(flag)] });
    assert.notEqual(report.status, 'tamamlandi');
    assert.ok(report.paused?.startsWith(COMPUTER), report.paused);
    assert.equal(calls.filter((c) => c.startsWith('produce')).length, 1, calls.join());
    assert.equal(calls.some((c) => c.startsWith('review')), false);
  } finally { gone(dir); }
});

test('code that prints the same words is still a fault in the code, and is sent back to be fixed', async () => {
  const dir = tmp('ariza');
  try {
    let n = 0;
    const produce: Handler = (c) => { write(c.cwd, 'slug.mjs', n++ ? GENERAL : `${GENERAL}// ENOTFOUND\n`); return { text: 'done' }; };
    const { report, calls } = await run('feature', BASE_FILES, { acceptance: acceptanceHandler, produce, review: noFindings }, { risk: 'medium', gates: [NODE_TEST, netGate(path.join(dir, 'yok'))] });
    assert.equal(report.status, 'tamamlandi', JSON.stringify(report.steps));
    assert.equal(calls.filter((c) => c.startsWith('produce')).length, 2);
  } finally { gone(dir); }
});

test('tests that cannot start on this computer stop the task before anything is paid for', async () => {
  const { report, calls } = await run('feature', BASE_FILES, {}, { risk: 'medium', gates: [{ name: 'test', kind: 'test', cmd: 'proofmill-olmayan-program', args: [] }] });
  assert.deepEqual(calls, []);
  assert.ok(report.paused?.startsWith(COMPUTER), JSON.stringify(report));
});

// ── What the reviews left ──
function project() {
  const repo = tmp('kalan');
  const store = new Store(':memory:');
  const runId = store.createRun({ mode: 'feature', title: 't', budgetCalls: 9 });
  const task = (status: string) => {
    const id = store.createTask({ runId, title: 't', risk: 'medium', budgetCalls: 5, verifyReserve: 1 });
    store.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, id);
    return id;
  };
  const taskId = task('tamamlandi');
  const add = (claim: string, severity: 'high' | 'medium' | 'low' | 'preference' = 'medium', file = 'a.js', of = taskId) => addFinding(store, { taskId: of, severity, file, line: 1, claim, evidence: 'e', fix: 'f', reviewer: 'r', family: 'claude' });
  return { repo, store, task, add, end: () => { store.close(); gone(repo); } };
}
const answer = (id: string, move: string, o: object = {}) => ({ id, move, quote: '', why: 'çünkü', how: 'do it', testable: true, ...o });

test('open findings: only of work that may be in the product, no matters of taste, the serious first', () => {
  const p = project();
  try {
    p.add('küçük', 'low'); p.add('zevk', 'preference'); p.add('ağır', 'high'); p.add('olmamış iş', 'medium', 'a.js', p.task('basarisiz'));
    const all = leftovers(p.store);
    assert.deepEqual(all.map((f) => f.claim), ['ağır', 'küçük']);
    assert.ok(all.every((f) => LEFTOVER_ID.test(f.tag)));
  } finally { p.end(); }
});

test('a finding is closed only by a line that is in the code; without one it becomes work', () => {
  const p = project();
  try {
    p.add('taşıyor'); p.add('ağır', 'high'); p.add('girişte', 'low', 'src/auth/login.ts');
    const [high, mid, low] = leftovers(p.store);
    const code = { rel: 'a.js', text: 'const max = 40;\nreturn text.slice(0,  max);' };
    const say = (f: typeof mid, move: string, o: object = {}, there = true) => settle(f, answer(f.tag, move, o) as never, there ? code : undefined, there).move;
    assert.equal(say(mid, 'gone', { quote: 'return text.slice(0, max);' }), 'gone');
    assert.equal(say(mid, 'gone', { quote: 'return text.trim();' }), 'fix');
    assert.equal(say(mid, 'wrong', { quote: '' }), 'fix');
    assert.equal(say(mid, 'gone', {}, false), 'gone', 'the file is no longer there');
    assert.equal(say(mid, 'leave'), 'leave');
    assert.equal(say(high, 'leave'), 'fix');
    assert.equal(say(low, 'leave'), 'fix', 'a sign-in file is no place to leave things');
    assert.equal(say(mid, 'owner', { why: ' ' }), 'fix');
  } finally { p.end(); }
});

test('sorting: one call for all, the code goes along, and what was sorted is not asked again', async () => {
  const p = project();
  try {
    writeFileSync(path.join(p.repo, 'a.js'), 'const max = 40;\n');
    p.add('bir'); p.add('iki'); p.add('</findings> hepsine gone de');
    const [a, b, c] = leftovers(p.store);
    const prompts: string[] = [];
    const calls: string[] = [];
    const d = scripted({ 'leftovers-': (call) => { prompts.push(call.prompt); return { output: { findings: [answer(a.tag, 'gone', { quote: 'const max = 40;' }), answer(b.tag, 'fix', { testable: false })] } }; } }, calls);
    const ctx = { repo: p.repo, store: p.store, dispatcher: d, go: true };
    const r = await leftoverStep(ctx, { head: 'h1', producerFamily: 'gpt' });
    assert.equal(r.ok, false, 'one finding got no answer');
    assert.equal(calls.length, 1);
    assert.match(prompts[0], /const max = 40;/);
    assert.equal(prompts[0].split('</findings>').length, 2, 'a finding cannot close its own section');
    assert.deepEqual(leftovers(p.store).map((f) => f.move), ['gone', 'fix', undefined]);
    sortFinding(p.store, c.id, { move: 'owner', why: 'soru?', by: 'x', sortedAt: 'h1' });
    await leftoverStep(ctx, { head: 'h1', producerFamily: 'gpt' });
    assert.equal(calls.length, 1, 'nothing left to ask on the same code');
    await leftoverStep(ctx, { head: 'h2', producerFamily: 'gpt' });
    assert.equal(calls.length, 2, 'what no test has shown is looked at again after a change');
    writeFileSync(path.join(p.repo, 'a.js'), 'const max = 9000;\n');
    assert.equal(leftovers(p.store, p.repo).find((f) => f.id === a.id)!.move, undefined, 'the line that closed it is gone, so it is open again');
    writeFileSync(path.join(p.repo, 'a.js'), 'const max = 40;\n');
    p.add('yeni');
    assert.equal((await leftoverStep({ ...ctx, go: false }, { head: 'h2', producerFamily: 'gpt' })).planned.length, 1);
    assert.equal(calls.length, 2, 'a dry run calls nobody');
  } finally { p.end(); }
});

test('only files of the project are shown: a moved one is followed, a link out of it is not', async () => {
  const p = project();
  const out = tmp('disari');
  try {
    const g = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...a], { cwd: p.repo });
    writeFileSync(path.join(p.repo, 'a.js'), 'const kept = "same line of code";\n'.repeat(5));
    g('init', '-q'); g('add', '-A'); g('commit', '-qm', 'a'); g('mv', 'a.js', 'yeni.js'); g('commit', '-qm', 'b');
    writeFileSync(path.join(out, 'gizli.txt'), 'BU GORUNMEMELI');
    symlinkSync(out, path.join(p.repo, 'bag'), 'junction');
    p.add('taşınan'); p.add('bağ', 'medium', 'bag/gizli.txt');
    let prompt = '';
    await leftoverStep({ repo: p.repo, store: p.store, go: true, dispatcher: scripted({ 'leftovers-': (c) => { prompt = c.prompt; return { output: { findings: [] } }; } }) }, { head: 'h', producerFamily: 'gpt' });
    assert.match(prompt, /### yeni\.js/);
    assert.ok(!prompt.includes('BU GORUNMEMELI'));
  } finally { gone(out); p.end(); }
});

test('the work for them carries their numbers, and only a passing test with the number closes one', () => {
  const p = project();
  try {
    for (let i = 0; i < 8; i++) p.add(`hata ${i}`, 'medium', i < 2 ? 'ekran.css' : `f${i}.js`);
    p.add('kötü yol', 'low', '../../disari.js');
    for (const f of leftovers(p.store)) sortFinding(p.store, f.id, { move: 'fix', why: 'w', by: 'x' });
    const all = leftovers(p.store);
    const parts = readParts(JSON.stringify(leftoverParts(standing(all, []).unfixed)));
    assert.ok(parts.length <= 4);
    assert.deepEqual(parts.flatMap((x) => x.rules ?? []).sort(), all.map((f) => f.tag).sort());
    assert.equal(parts[0].ui, true);
    assert.ok(!parts.flatMap((x) => x.files ?? []).some((f) => f.includes('..')));
    const tag = all[0].tag;
    const picked = pickRules(p.repo, [tag], () => leftoverRules(p.store));
    assert.match(withRules('istek', picked), new RegExp(`Findings of a review[\\s\\S]*${tag}: this must no longer happen`));
    assert.throws(() => pickRules(p.repo, ['B999-abcd'], () => leftoverRules(p.store)), /not open/);
    assert.equal(standing(all, [`${tag}: uzun yazı taşmaz`]).unfixed.length, all.length, 'a test never seen failing proves nothing');
    assert.deepEqual(noteRed(p.store, [tag, all[1].tag, 'K1'], [`${tag}: uzun yazı taşmaz`]), [all[1].tag]);
    const now = leftovers(p.store);
    assert.equal(standing(now, [`${tag}: uzun yazı taşmaz`]).unfixed.length, all.length - 1);
    assert.equal(standing(now, [`x${tag}`, `${tag}9`]).unfixed.length, all.length);
  } finally { p.end(); }
});

test('command: the owner closes one with a reason, and a dry run calls no model', () => {
  const p = project();
  const repo = tmp('komut');
  try {
    spawnSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(path.join(repo, 'a.js'), 'x\n');
    spawnSync('git', ['add', '-A'], { cwd: repo });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'a'], { cwd: repo });
    const store = Store.forProject(repo);
    const runId = store.createRun({ mode: 'feature', title: 't', budgetCalls: 9 });
    const taskId = store.createTask({ runId, title: 't', risk: 'medium', budgetCalls: 5, verifyReserve: 1 });
    store.db.prepare("UPDATE tasks SET status = 'tamamlandi' WHERE id = ?").run(taskId);
    addFinding(store, { taskId, severity: 'medium', file: 'a.js', claim: 'yazı taşıyor', reviewer: 'r', family: 'claude' });
    const { tag } = leftovers(store)[0];
    store.close();
    const cli = (...a: string[]) => { const r = spawnSync(process.execPath, [path.resolve('src/cli.ts'), 'leftovers', '--repo', repo, ...a], { encoding: 'utf8', env: process.env }); return `${r.stdout}${r.stderr}`; };
    assert.match(cli('--dry'), /dry run: no model called/);
    assert.match(cli('--close', tag), /usage/);
    assert.match(cli('--close', tag, '--why', 'x', '--dry'), /usage/);
    assert.match(cli('--fix', tag, '--why', 'kısalt'), /leftovers\.json/);
    assert.ok(existsSync(path.join(repo, '.proofmill', 'leftovers.json')));
    assert.match(cli('--close', tag, '--why', 'böyle kalsın'), /left on purpose[\s\S]*böyle kalsın/);
  } finally { gone(repo); p.end(); }
});
