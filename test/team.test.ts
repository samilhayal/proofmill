// Team mode: several workers at the same time, joined one by one. Workers are scripted; git, the
// checks and the joining are real.

import { NODE_TEST, noFindings, repo, scripted, write, type Handler } from './task-kit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { lessons, noteFailures, ruleOf } from '../src/engine/lessons.ts';
import { chainWarnings, clash, heldBy, readParts, runTeam, type Part, type TeamReport } from '../src/engine/team.ts';
import type { Dispatcher, Worker, WorkerCall } from '../src/engine/dispatch.ts';
import { mergeFlows } from '../src/play/flows.ts';
import { Store } from '../src/store/db.ts';

const PKG = { 'package.json': '{"type":"module"}\n', 'base.test.mjs': "import {test} from 'node:test';\ntest('base', () => {});\n" };
const okTest = (name: string, body = '') => `import {test} from 'node:test';\nimport assert from 'node:assert';\n${body || `test('${name}', () => assert.ok(true));`}\n`;

/** Each part's request is "<file> <text>[ | <file> <text>]": the worker writes exactly that. */
async function team(parts: Part[], o: { parallel?: number; only?: string[]; files?: Record<string, string>; onProduce?: (call: WorkerCall, w: Worker) => ReturnType<Handler>; edit?: (d: Dispatcher) => Dispatcher } = {}, check: (r: TeamReport, x: { dir: string; g: (...a: string[]) => string; most: number; prompts: string[]; said: string[]; sent: string[] }) => void) {
  const r = repo({ ...PKG, ...o.files });
  const store = new Store(':memory:');
  const hidden = mkdtempSync(path.join(os.tmpdir(), 'proofmill-hid-'));
  process.env.PROOFMILL_HIDDEN_DIR = hidden;
  let now = 0;
  let most = 0;
  const prompts: string[] = [];
  const said: string[] = [];
  const sent: string[] = [];
  const plain = scripted({
    produce: (call, w) => {
      prompts.push(call.prompt);
      const early = o.onProduce?.(call, w);
      if (early) return early;
      for (const one of /^<request>\n([\s\S]*?)\n<\/request>/m.exec(call.prompt)![1].split(' | ')) {
        const [file, ...text] = one.split(' ');
        write(call.cwd, file, `${text.join(' ').replaceAll('\\n', '\n')}\n`);
      }
      return { text: 'done' };
    },
    review: noFindings,
  });
  const slow: Dispatcher = {
    ...plain,
    async call(w, call, site) {
      if (!site.stepKey.startsWith('produce')) return plain.call(w, call, site);
      most = Math.max(most, ++now);
      await new Promise((done) => setTimeout(done, 150));
      now--;
      return plain.call(w, call, site);
    },
  };
  try {
    const report = await runTeam({ repo: r.dir, base: 'HEAD', parts: readParts(JSON.stringify(parts.map((p) => ({ mode: 'quick', risk: 'low', size: 'S', ...p })))), only: o.only, parallel: o.parallel ?? 3, dispatcher: o.edit ? o.edit(slow) : slow, store, gates: [NODE_TEST], say: (l) => said.push(l), onJoined: (branch, commit) => sent.push(`${branch} ${commit}`) });
    check(report, { dir: r.dir, g: r.g as (...a: string[]) => string, most, prompts, said, sent });
  } finally {
    store.close();
    delete process.env.PROOFMILL_HIDDEN_DIR;
    rmSync(r.dir, { recursive: true, force: true });
    rmSync(hidden, { recursive: true, force: true });
  }
}

const states = (r: TeamReport) => Object.fromEntries(r.parts.map((p) => [p.id, p.state]));

test('three workers at the same time end on one branch; the owner\'s branch does not move', async () => {
  await team([{ id: 'a', request: 'a.txt bir' }, { id: 'b', request: 'b.txt iki' }, { id: 'c', request: 'c.txt üç' }], {}, (r, x) => {
    assert.deepEqual(states(r), { a: 'birlesti', b: 'birlesti', c: 'birlesti' }, x.said.join('\n'));
    assert.equal(x.most, 3);
    assert.equal(x.sent.length, 3, 'a copy can go out after every part');
    assert.equal(x.sent[2], `${r.branch} ${x.g('rev-parse', r.branch!).trim()}`);
    for (const [f, t] of [['a.txt', 'bir'], ['b.txt', 'iki'], ['c.txt', 'üç']]) assert.equal(x.g('show', `${r.branch}:${f}`).trim(), t);
    assert.equal(x.g('rev-list', '--count', 'HEAD').trim(), '1');
    assert.equal(x.g('worktree', 'list').trim().split('\n').length, 1, 'no work folder is left');
    assert.match(x.prompts[0], /<parallel_work>\s*- b: b\.txt iki/);
    assert.match(readFileSync(r.file, 'utf8'), /3\/3 parts joined/);
  });
});

test('no more workers than asked; a part that waits starts from what it waited for', async () => {
  let seen = '';
  await team([{ id: 'a', request: 'a.txt bir' }, { id: 'b', request: 'b.txt iki' }, { id: 'son', request: 'c.txt üç', after: ['a'] }], {
    parallel: 1, onProduce: (call) => { if (call.prompt.includes('<request>\nc.txt')) seen = readFileSync(path.join(call.cwd, 'a.txt'), 'utf8'); },
  }, (r, x) => {
    assert.ok(r.ok);
    assert.equal(x.most, 1);
    assert.equal(seen.trim(), 'bir');
  });
});

test('parts that name the same folder take turns, so neither overwrites the other', async () => {
  await team([{ id: 'a', request: 'src/a.txt bir', files: ['src/'] }, { id: 'b', request: 'src/b.txt iki', files: ['src/b.txt'] }], {}, (r, x) => {
    assert.ok(r.ok);
    assert.equal(x.most, 1);
  });
  const p = (files: string[]): Part => ({ id: 'x', request: 'x', files });
  assert.ok(clash(p(['./src\\cart']), p(['src/cart/list.ts'])));
  assert.ok(!clash(p(['src/cart']), p(['src/cart-old/list.ts'])));
  assert.ok(!clash(p([]), p(['src'])));
});

test('a real conflict stays on its own branch; what waited for it does not start; the rest joins', async () => {
  await team([{ id: 'a', request: 'x.txt bir', }, { id: 'b', request: 'x.txt iki' }, { id: 'c', request: 'c.txt üç', after: ['b'] }, { id: 'd', request: 'd.txt dört' }], {}, (r, x) => {
    const s = states(r);
    assert.deepEqual([s.a, s.b].sort(), ['birlesti', 'cakisti']);
    assert.equal(s.d, 'birlesti');
    const lost = r.parts.find((p) => p.state === 'cakisti')!;
    assert.ok(x.g('rev-parse', '--verify', lost.branch!).trim());
    if (lost.id === 'b') {
      assert.equal(s.c, 'baslamadi');
      assert.match(readFileSync(r.file, 'utf8'), new RegExp(`--base ${r.branch} --only b,c`));
    }
  });
});

test('a stuck part holds only what needs it; the rest is built, and the report asks once with what waits', async () => {
  await team([{ id: 'x', request: 'x.txt bir' }, { id: 'a', request: 'x.txt iki' }, { id: 'b', request: 'b.txt b', after: ['a'] }, { id: 'c', request: 'c.txt c', after: ['b'] }, { id: 'd', request: 'd.txt d' }, { id: 'e', request: 'e.txt e', after: ['d'] }], {
    parallel: 1, onProduce: (call) => (call.prompt.includes('<request>\nx.txt iki') ? { text: 'nothing' } : undefined),
  }, (r, x) => {
    const s = states(r);
    assert.deepEqual([s.x, s.b, s.c, s.d, s.e], ['birlesti', 'baslamadi', 'baslamadi', 'birlesti', 'birlesti'], x.said.join('\n'));
    assert.deepEqual(r.stuck.map((k) => [k.part.id, k.held]), [['a', ['b', 'c']]]);
    const report = readFileSync(r.file, 'utf8');
    assert.match(report, /## Waiting for a decision[^\n]*\n- a: .* waiting for it: b, c\n/);
    assert.equal(report.match(/waiting for it/g)!.length, 1);
  });
});

test('a chain that one part can stop is said before work starts; parts that stand alone say nothing', () => {
  const chain = (...a: [string, string[]?][]): Part[] => a.map(([id, after]) => ({ id, request: 'x', after }));
  const night = chain(['a'], ['b', ['a']], ['c', ['b']], ['d', ['c']]);
  assert.deepEqual(heldBy(night, 'a'), ['b', 'c', 'd']);
  assert.match(chainWarnings(night).join('\n'), /! if a gets stuck, 3 part\(s\) do not start: b, c, d/);
  assert.deepEqual(chainWarnings(chain(['a'], ['b', ['a']], ['c'], ['d'])), []);
  assert.deepEqual(chainWarnings(chain(['a'], ['b', ['a']])), []);
});

test('two parts that each work but break together: the second is left out', async () => {
  const limit = okTest('', "import {n} from './n.mjs';\nimport {m} from './m.mjs';\ntest('together at most 3', () => assert.ok(n + m <= 3));");
  await team([{ id: 'n', request: 'n.mjs export const n = 2;' }, { id: 'm', request: 'm.mjs export const m = 2;' }], { files: { 'n.mjs': 'export const n = 1;\n', 'm.mjs': 'export const m = 1;\n', 'sum.test.mjs': limit } }, (r, x) => {
    assert.deepEqual(Object.values(states(r)).sort(), ['birlesti', 'birlikte-bozuk'], x.said.join('\n'));
    assert.equal(r.ok, false);
  });
});

test('--only runs the leftovers; an unknown name is refused', async () => {
  await team([{ id: 'a', request: 'a.txt bir' }, { id: 'b', request: 'b.txt iki', after: ['a'] }], { only: ['b'] }, (r) => assert.deepEqual(states(r), { b: 'birlesti' }));
  await assert.rejects(team([{ id: 'a', request: 'a.txt bir' }], { only: ['yok'] }, () => {}), /no part "yok"/);
});

test('a wrong list is refused before anything runs', () => {
  const bad = (list: unknown, why: RegExp) => assert.throws(() => readParts(typeof list === 'string' ? list : JSON.stringify(list)), why);
  bad('{', /not JSON/);
  bad([], /1 to 20/);
  bad([{ id: 'A b', request: 'x' }], /bad part id/);
  bad([{ id: 'a', request: ' ' }], /no request/);
  bad([{ id: 'a', request: 'x' }, { id: 'a', request: 'y' }], /twice/);
  bad([{ id: 'a', request: 'x', after: ['z'] }], /not in the list/);
  bad([{ id: 'a', request: 'x', after: ['b'] }, { id: 'b', request: 'x', after: ['a'] }], /circle/);
  bad([{ id: 'a', request: 'x', risk: 'huge' }], /risk/);
  bad([{ id: 'a', request: 'x', files: [''] }], /files must be/);
});

test('limit reached in the middle: another account goes on in the same folder with the full request', async () => {
  const spare: Worker = { role: 'produce', agentId: 'codex-2', model: 'gpt-x', family: 'gpt', why: 'test' };
  let stopped = false;
  await team([{ id: 'a', request: 'a.txt bir' }], {
    onProduce: (call, w) => {
      if (w.agentId !== 'codex') return void assert.equal(readFileSync(path.join(call.cwd, 'yarim.txt'), 'utf8').trim(), 'yarım', 'the unfinished work is there');
      write(call.cwd, 'yarim.txt', 'yarım\n');
      stopped = true;
      return { fail: 'codex: daily token cap reached' };
    },
    edit: (d) => ({ ...d, pick: (role, opts) => (role.startsWith('produce_') && stopped ? spare : d.pick(role, opts)) }),
  }, (r, x) => {
    assert.ok(r.ok, x.said.join('\n'));
    assert.equal(x.prompts.length, 2);
    assert.match(x.prompts[1], /Another worker started this/);
    assert.match(r.parts[0].task!.steps.map((s) => s.note).join('\n'), /codex-2 · gpt-x takes over/);
  });
});

test('limit reached and nobody left: the part fails with the reason, nothing is asked twice', async () => {
  await team([{ id: 'a', request: 'a.txt bir' }], { onProduce: () => ({ fail: 'codex: daily call cap reached' }) }, (r, x) => {
    assert.equal(r.ok, false);
    assert.equal(x.prompts.length, 1);
    assert.match(r.parts[0].note, /daily call cap reached/);
  });
});

test('robot flows of two screen parts are put together; a real difference is not', () => {
  const file = (flows: unknown[], more = {}) => JSON.stringify({ url: 'http://localhost:1', ...more, flows });
  const [f, g, h] = ['bir', 'iki', 'üç'].map((name) => ({ name, steps: [{ goto: '/' }] }));
  const names = (s?: string) => (JSON.parse(s!) as { flows: { name: string }[] }).flows.map((x) => x.name);
  assert.deepEqual(names(mergeFlows(file([f]), file([f, g]), file([f, h]))), ['bir', 'iki', 'üç']);
  assert.deepEqual(names(mergeFlows(file([f]), file([f, g]), file([f, g]))), ['bir', 'iki']);
  const other = { ...f, steps: [{ goto: '/x' }] };
  assert.equal(mergeFlows(file([f]), file([{ ...f, steps: [{ goto: '/y' }] }]), file([other])), undefined);
  assert.deepEqual(JSON.parse(mergeFlows(file([f]), file([f, g]), file([other]))!).flows[0], other, 'only one side changed it');
  assert.equal(JSON.parse(mergeFlows(file([f]), file([f], { url: 'http://localhost:2' }), file([f, g]))!).url, 'http://localhost:2');
  assert.equal(mergeFlows(file([f, g]), file([g]), file([other, g])), undefined, 'removed on one side, changed on the other');
  assert.equal(mergeFlows('{', file([f]), file([g])), undefined);
});

test('lessons: a rule that failed in two tasks is told, one task or an old one is not', () => {
  assert.equal(ruleOf('src/a.ts:4 unused: nothing uses the new export "x"; remove it'), 'unused');
  assert.equal(ruleOf('src/a.ts:4 copied code: the same 8 or more lines are at b.ts:1; share one version'), 'copied code');
  assert.equal(ruleOf('src/a.ts:4 security, raw HTML: el.innerHTML = a (b) (use textContent)'), 'security, raw HTML (use textContent)');
  assert.equal(ruleOf("typecheck: new failure\nsrc/a.ts(3,1): error TS2532: Object 'x' is possibly 'undefined'."), 'type error TS2532: Object … is possibly ….');
  assert.equal(ruleOf('test: 1 newly broken test(s) — failing: cart total\nexpected 3'), undefined);
  const store = new Store(':memory:');
  const run = store.createRun({ mode: 'quick', title: 't', budgetCalls: 1 });
  const task = () => store.createTask({ runId: run, title: 't', risk: 'low', budgetCalls: 1, verifyReserve: 0 });
  const [t1, t2] = [task(), task()];
  noteFailures(store, t1, 's', ['a.ts:1 lint off: x', 'b.ts:9 lint off: y', 'a.ts:1 unused: z']);
  assert.deepEqual(lessons(store), [], 'twice in one task is one task');
  noteFailures(store, t2, 's', ['c.ts:1 lint off: x']);
  assert.deepEqual(lessons(store), ['- lint off — failed the checks in 2 earlier tasks']);
  store.db.exec("UPDATE evidence SET at = datetime('now', '-60 days')");
  assert.deepEqual(lessons(store), []);
  store.close();
});
