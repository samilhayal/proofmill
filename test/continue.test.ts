// Rules of the plan tied to tests, shared decisions, going on after a cut, and the way back to the
// plan. Workers are scripted; git, the checks, the store and the saved state are real.

import { acceptanceHandler, BASE_FILES, CHEAT, GENERAL, HIDDEN, NODE_TEST, noFindings, repo, ROBOT, scripted, SPACES, VISIBLE, write, type Handler } from './task-kit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { checkpointOf, checkpoints, claimCheckpoint, dropCheckpoint } from '../src/engine/checkpoint.ts';
import { resumeTask, runTask, type TaskOptions } from '../src/engine/task.ts';
import { resumeTeam, runTeam, type Part } from '../src/engine/team.ts';
import { planRules, rulesWithoutTest, titlesIn } from '../src/engine/rules.ts';
import type { Dispatcher } from '../src/engine/dispatch.ts';
import { Store } from '../src/store/db.ts';

const PLAN = 'docs/proofmill/plan.md';
const RULES = '# Plan\n\n## Rules\n- K1: "Hello World" becomes "hello-world"\n- K2: words are joined by one dash,\n  never two\n- K3 (untestable): it feels quick\n';
const tagged = (id: string) => VISIBLE.replace("test('slug", `test('${id}: slug`);
const good: Handler = (c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; };

interface Lab { dir: string; g: (...a: string[]) => string; store: Store; calls: string[]; go: (h: Record<string, Handler>, x?: Partial<TaskOptions>) => ReturnType<typeof runTask>; on: (id: number, h: Record<string, Handler>) => ReturnType<typeof resumeTask>; hang: (h: Record<string, Handler>, step: string, half?: Handler) => { d: Dispatcher; there: Promise<void> }; hidden: string }

async function lab(files: Record<string, string>, fn: (l: Lab) => Promise<void>): Promise<void> {
  const r = repo({ ...BASE_FILES, ...files });
  const store = new Store(':memory:');
  const hidden = mkdtempSync(path.join(os.tmpdir(), 'proofmill-hid-'));
  process.env.PROOFMILL_HIDDEN_DIR = hidden;
  const calls: string[] = [];
  const base = { repo: r.dir, store, gates: [NODE_TEST] };
  try {
    await fn({
      dir: r.dir, g: r.g as Lab['g'], store, calls, hidden,
      go: (h, x = {}) => runTask({ ...base, base: 'HEAD', mode: 'feature', request: 'add slug(title)', dispatcher: scripted(h, calls), ...x }),
      on: (taskId, h) => resumeTask({ ...base, taskId, dispatcher: scripted(h, calls) }),
      // The process dies in the middle of a call: its promise never comes back.
      hang(h, step, half) {
        const plain = scripted(h, calls);
        let tell = () => {};
        const there = new Promise<void>((ok) => { tell = ok; });
        return { there, d: { ...plain, call(w, call, site) {
          if (!site.stepKey.startsWith(step)) return plain.call(w, call, site);
          calls.push(`${site.stepKey} (cut)`);
          half?.(call, w, site);
          tell();
          return new Promise(() => {});
        } } };
      },
    });
  } finally {
    store.close();
    delete process.env.PROOFMILL_HIDDEN_DIR;
    rmSync(r.dir, { recursive: true, force: true });
    rmSync(hidden, { recursive: true, force: true });
  }
}
/** The process that worked on it is gone. */
const died = (store: Store) => store.db.exec('UPDATE checkpoints SET pid = 0');

test('rules: numbered lines are read with their next line; a number used twice is refused', () => {
  const rules = planRules(RULES);
  assert.deepEqual(rules.map((r) => [r.id, r.untestable]), [['K1', false], ['K2', false], ['K3', true]]);
  assert.equal(rules[1].text, 'words are joined by one dash, never two');
  assert.throws(() => planRules('- K1: a\n- K1: b'), /two rules named K1/);
  assert.equal(planRules('text about K1 and more').length, 0);
});

test('rules: K1 is not covered by K10, and skipped tests carry nothing', () => {
  const rule = planRules('- K1: a');
  assert.equal(rulesWithoutTest(rule, ['K10: other']).length, 1);
  assert.equal(rulesWithoutTest(rule, ['test_K1_slug']).length, 0);
  assert.deepEqual(titlesIn("it.skip('K1: a', f);\nit('K2: b', f);\nit.each([[1]])('K3: %s', f);\ndef test_K4():"), ['K2: b', 'K3: %s', 'test_K4']);
});

test('rules: a rule without a test stops the task before any code is paid for', () => lab({ [PLAN]: RULES }, async (l) => {
  let asked = '';
  const r = await l.go({ acceptance: acceptanceHandler, 'tests-answer': (c) => { asked = c.prompt; return { output: { answers: [{ accepted: false, why: 'cannot' }], visible: [], hidden: [] } }; }, produce: good }, { rules: ['K1'] });
  assert.equal(r.status, 'beklemede');
  assert.deepEqual(l.calls, ['acceptance', 'tests-answer']);
  assert.match(asked, /no visible test carries K1 in its name/);
  assert.match(r.asks.join('\n'), /K1 \(untestable\)/);
}));

test('rules: a test whose name the engine cannot find is asked for once more, with the reason', () => lab({ [PLAN]: RULES }, async (l) => {
  let why = '';
  const built = VISIBLE.replace("test('slug", "const named = (n, f) => test(`K${1}: ${n}`, f);\nnamed('slug");
  const r = await l.go({
    acceptance: acceptanceHandler,
    'tests-answer': () => ({ output: { answers: [{ accepted: true, why: 'yes' }], visible: [{ path: 'test/k1.test.mjs', content: built }], hidden: [] } }),
    'tests-rules': (c) => { why = c.prompt; return { output: { answers: [{ accepted: true, why: 'yes' }], visible: [{ path: 'test/k1b.test.mjs', content: tagged('K1') }], hidden: [] } }; },
    produce: good, review: noFindings,
  }, { rules: ['K1'] });
  assert.equal(r.status, 'tamamlandi', JSON.stringify(r.steps));
  assert.match(why, /a helper, a loop or a template is not found/);
}));

test('the project limit stops the work before a call that would not fit; raised, it goes on from there', () => lab({}, async (l) => {
  const { gatedCall } = await import('../src/engine/call.ts');
  const { fakeAdapter } = await import('../src/agents/fake.ts');
  const { checkTokenLimit, PROJECT_LIMIT } = await import('../src/router/budget.ts');
  const run = l.store.createRun({ mode: 'x', title: 't', budgetCalls: 9 });
  const spend = (n: number) => { const id = l.store.reserveCall({ runId: run, kind: 'produce', agentId: 'a', family: 'gpt' }); return () => l.store.completeCall(id, { ok: true, inputTokens: n, outputTokens: 0, estimated: false, durationMs: 1, timedOut: false, rateLimited: false }); };
  spend(900_000)();
  assert.equal(checkTokenLimit(l.store, 'produce').ok, true, 'no limit unless the owner sets one');
  l.store.setTokenLimit(100_000);
  assert.equal(l.store.tokenLimit()!.used, 0, 'what was spent before does not count');
  l.store.db.exec("UPDATE calls SET input_tokens = 30000");
  const two = [spend(30_000), spend(30_000)];
  assert.equal(l.store.tokenLimit()!.running, 60_000, 'calls that still run are counted by what they usually cost');
  two.forEach((done) => done());
  assert.equal(checkTokenLimit(l.store, 'produce').ok, true);
  spend(30_000)();
  let asked = 0;
  const g = await gatedCall({ store: l.store, runId: run, kind: 'produce', run: (async () => { asked++; throw new Error('called'); }) as never }, fakeAdapter('a', 'gpt', () => ({}) as never), { prompt: 'p', cwd: '.', mode: 'read', timeoutMs: 1 } as never);
  assert.equal(g.status, 'refused');
  assert.equal(asked, 0, 'no model is called');
  const full = (g as { reason: string }).reason;
  assert.ok(full.startsWith(PROJECT_LIMIT));

  const plain = scripted({ acceptance: acceptanceHandler, produce: good, review: noFindings }, l.calls);
  const r = await l.go({}, { dispatcher: { ...plain, call: async (w, c, s) => (s.stepKey.startsWith('produce') ? { ok: false, reason: full } : plain.call(w, c, s)) } });
  assert.ok(r.paused?.startsWith(PROJECT_LIMIT), 'it waits; it did not fail');
  l.store.setTokenLimit(500_000, true);
  assert.equal(l.store.tokenLimit()!.tokens, 600_000);
  l.calls.length = 0;
  const on = await l.on(r.taskId, { produce: good, review: noFindings });
  assert.equal(on.status, 'tamamlandi', JSON.stringify(on.steps));
  assert.deepEqual(l.calls, ['produce-0', 'review'], 'the tests are not paid for again');
}));

test('a task closed by hand leaves a report that says why', () => {
  const r = repo({ ...BASE_FILES });
  try {
    const store = Store.forProject(r.dir);
    const runId = store.createRun({ mode: 'feature', title: 'add slug', budgetCalls: 5 });
    const id = store.createTask({ runId, title: 'add slug', risk: 'medium', budgetCalls: 5, verifyReserve: 1 });
    store.setTaskStatus(id, 'running');
    store.db.exec("UPDATE runs SET created_at = '2020-01-01 00:00:00'");
    store.close();
    const out = spawnSync(process.execPath, ['src/cli.ts', 'tasks', '--repo', r.dir, '--abandon', String(id), '--why', 'the owner changed the design'], { encoding: 'utf8' });
    assert.match(out.stdout, /abandoned/, out.stderr);
    assert.match(readFileSync(path.join(r.dir, `.proofmill/reports/task-${id}.md`), 'utf8'), /closed by hand after "start": the owner changed the design/);
    const limit = (...a: string[]) => spawnSync(process.execPath, ['src/cli.ts', 'limit', '--repo', r.dir, ...a], { encoding: 'utf8' });
    assert.match(limit('+5k').stderr + limit('+5k').stdout, /no limit to raise yet/);
    assert.match(limit('2m').stdout, /2000k/);
    assert.match(limit('+500k').stdout, /2500k/);
    assert.match(limit('off').stdout, /no token limit/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('rules: the writer adds the missing test once, and the finished work proves the rule', () => lab({ [PLAN]: RULES }, async (l) => {
  let first = '';
  const r = await l.go({
    acceptance: (c, w, s) => { first = c.prompt; return acceptanceHandler(c, w, s); },
    'tests-answer': () => ({ output: { answers: [{ accepted: true, why: 'yes' }], visible: [{ path: 'test/k1.test.mjs', content: tagged('K1') }], hidden: [] } }),
    produce: good, review: noFindings,
  }, { rules: ['K1', 'K3'] });
  assert.equal(r.status, 'tamamlandi', JSON.stringify(r.steps));
  assert.match(first, /Rules of the plan this work must meet:\n- K1: "Hello World"/);
  assert.match(first, /carries its number in its own name/);
  assert.match(r.steps.find((s) => s.step === 'rules')!.note, /K1, K3 \(cannot be tested\)/);
}));

test('rules: an unknown number, and rules in a task without tests, are refused', () => lab({ [PLAN]: RULES }, async (l) => {
  const unknown = await l.go({ produce: good }, { rules: ['K9'] });
  assert.match(unknown.steps.at(-1)!.note, /rule K9 is not in/);
  const quick = await l.go({ produce: good }, { rules: ['K1'], mode: 'quick' });
  assert.match(quick.steps.at(-1)!.note, /need tests written first/);
  assert.deepEqual(l.calls, [], 'nothing was paid for');
}));

test('rules: a robot flow with the number is enough on a small screen task', () => lab({ [PLAN]: '- K1: the screen says hello\n', 'screen.txt': 'x', 'a.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n", 'proofmill.play.json': '{"static":".","flows":[{"name":"first","steps":[{"expect":"x"}]}]}' }, async (l) => {
  const flow = (name: string) => ({ name, covers: '', steps: [{ do: 'expect', target: 'hello', text: '' }] });
  const r = await l.go({
    acceptance: () => ({ output: { visible: [], hidden: [], flows: [flow('greets')], notes: '' } }),
    'tests-answer': () => ({ output: { answers: [{ accepted: true, why: '' }], visible: [], hidden: [], flows: [flow('K1: greets')] } }),
    produce: (c) => { write(c.cwd, 'screen.txt', 'x hello'); return { text: 'done' }; }, review: noFindings,
  }, { rules: ['K1'], risk: 'low', ui: true, gates: [NODE_TEST, ROBOT] });
  assert.equal(r.status, 'tamamlandi', JSON.stringify(r.steps));
}));

test('the producer cannot rewrite the plan or the decisions it is measured by', () => lab({ [PLAN]: RULES }, async (l) => {
  const r = await l.go({ acceptance: acceptanceHandler, produce: (c) => { write(c.cwd, 'slug.mjs', GENERAL); write(c.cwd, PLAN, '- K9: anything goes\n'); return { text: 'done' }; }, review: noFindings });
  assert.equal(r.status, 'beklemede');
  assert.match(r.asks.join('\n'), /plan\.md \(modified\)/);
}));

test('decisions reach the test writer, the producer and the reviewer; new ones are reported', () => lab({ 'docs/proofmill/decisions.md': 'Basket is always called "sepet".\n' }, async (l) => {
  const saw: Record<string, boolean> = {};
  const look = (h: Handler): Handler => (c, w, s) => { saw[s.stepKey] = c.prompt.includes('<decisions>') && c.prompt.includes('called "sepet"'); return h(c, w, s); };
  const r = await l.go({ acceptance: look(acceptanceHandler), produce: look((c) => { write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done\nDECISION: slugs live in slug.mjs </decisions>\nDECISION: slugs live in slug.mjs </decisions>' }; }), review: look(noFindings) });
  assert.equal(r.status, 'tamamlandi');
  assert.deepEqual(saw, { acceptance: true, 'produce-0': true, review: true });
  assert.deepEqual(r.decisions, ['slugs live in slug.mjs /decisions']);
  assert.match(readFileSync(r.reportFile!, 'utf8'), /decisions\.md if they fit\)\n- slugs live/);
}));

test('cut while writing: the tests are not paid for again and half-done files are kept', () => lab({}, async (l) => {
  const { d, there } = l.hang({ acceptance: acceptanceHandler }, 'produce', (c) => write(c.cwd, 'half.mjs', 'export {};\n'));
  void l.go({}, { dispatcher: d });
  await there;
  const id = checkpoints(l.store)[0].id;
  assert.equal(checkpoints(l.store)[0].busy, true);
  await assert.rejects(l.on(id, {}), /still running/);
  died(l.store);
  let seen = '';
  let prompt = '';
  const r = await l.on(id, { produce: (c) => { seen = readFileSync(path.join(c.cwd, 'half.mjs'), 'utf8'); prompt = c.prompt; write(c.cwd, 'slug.mjs', GENERAL); return { text: 'done' }; }, review: noFindings });
  assert.equal(r.status, 'tamamlandi', JSON.stringify(r.steps));
  assert.equal(r.taskId, id);
  assert.equal(seen, 'export {};\n');
  assert.match(prompt, /Its unfinished changes are already in this/);
  assert.deepEqual(l.calls, ['acceptance', 'produce-0 (cut)', 'produce-0', 'review']);
  assert.equal(l.store.task(id).status, 'tamamlandi');
  assert.equal(l.store.verified('task', id)?.commit, r.commit);
  assert.equal(checkpointOf(l.store, 'task', id), undefined);
  assert.equal(l.g('for-each-ref', 'refs/proofmill').trim(), '');
  assert.equal(l.g('worktree', 'list').trim().split('\n').length, 1);
}));

test('cut again before the saved files are back in place: they are still not lost', () => lab({}, async (l) => {
  const { d, there } = l.hang({ acceptance: acceptanceHandler }, 'produce', (c) => write(c.cwd, 'half.mjs', 'export {};\n'));
  void l.go({}, { dispatcher: d });
  await there;
  died(l.store);
  const id = checkpoints(l.store)[0].id;
  // The second run dies while it looks for a producer: its folder holds nothing but the base.
  let tell = () => {};
  const early = new Promise<void>((ok) => { tell = ok; });
  void resumeTask({ repo: l.dir, store: l.store, gates: [NODE_TEST], taskId: id, dispatcher: { ...scripted({}), check: () => { tell(); return new Promise(() => {}); } } });
  await early;
  died(l.store);
  // The writer of the tests may not write the code; the refusal must not close the task.
  const plain = scripted({});
  const wrong = await resumeTask({ repo: l.dir, store: l.store, gates: [NODE_TEST], taskId: id, dispatcher: { ...plain, pick: (role, x) => ({ ...plain.pick(role, x), family: 'gemini' }) } });
  assert.match(wrong.paused ?? '', /may not write the code too/);
  const r = await l.on(id, { produce: (c, w, s) => { assert.ok(existsSync(path.join(c.cwd, 'half.mjs'))); return good(c, w, s); }, review: noFindings });
  assert.equal(r.status, 'tamamlandi', JSON.stringify(r.steps));
}));

test('a run that still renews its record is not taken over, however long it takes', () => lab({}, async (l) => {
  const { d, there } = l.hang({ acceptance: acceptanceHandler }, 'produce');
  void l.go({}, { dispatcher: d });
  await there;
  l.store.db.exec("UPDATE checkpoints SET at = datetime('now', '-90 minutes')");
  await assert.rejects(l.on(checkpoints(l.store)[0].id, {}), /still running/);
  l.store.db.exec("UPDATE checkpoints SET at = datetime('now', '-3 hours')");
  assert.equal(checkpoints(l.store)[0].busy, false, 'the process id was given to another program long ago');
  const id = checkpoints(l.store)[0].id;
  assert.equal(claimCheckpoint(l.store, 'task', id, 10).stage, 'tests');
  l.store.db.exec('UPDATE checkpoints SET pid = 1');
  assert.equal(dropCheckpoint(l.store, 'task', id, { own: true }), false, 'the record of the run that took over stays');
  assert.ok(checkpointOf(l.store, 'task', id));
}));

test('cut while reviewing: the code is not written again, and the checks still run on it', () => lab({}, async (l) => {
  const { d, there } = l.hang({ acceptance: acceptanceHandler, produce: good }, 'review');
  void l.go({}, { dispatcher: d });
  await there;
  died(l.store);
  const id = checkpoints(l.store)[0].id;
  const r = await l.on(id, { review: noFindings });
  assert.equal(r.status, 'tamamlandi', JSON.stringify(r.steps));
  assert.deepEqual(l.calls, ['acceptance', 'produce-0', 'review (cut)', 'review']);
  assert.equal(l.g('show', `${r.branch}:slug.mjs`), GENERAL);
}));

test('cut while fixing a proven finding: the finding is not lost', () => lab({}, async (l) => {
  const review: Handler = () => ({ output: { summary: '', missing_context: [], findings: [{ severity: 'high', file: 'slug.mjs', line: 1, claim: 'double spaces give two dashes', evidence: 'split', fix: '', test: SPACES }] } });
  const { d, there } = l.hang({ acceptance: acceptanceHandler, produce: good, review }, 'finding-fix');
  void l.go({}, { dispatcher: d });
  await there;
  died(l.store);
  const id = checkpoints(l.store)[0].id;
  let prompt = '';
  const r = await l.on(id, { 'finding-fix': (c) => { prompt = c.prompt; write(c.cwd, 'slug.mjs', "export const slug = (s) => s.toLowerCase().split(/ +/).join('-');\n"); return { text: 'done' }; } });
  assert.equal(r.status, 'tamamlandi', JSON.stringify([r.steps, r.asks]));
  assert.match(prompt, /double spaces give two dashes/);
  assert.equal(r.findings[0].status, 'dogrulandi');
  assert.deepEqual(l.calls.slice(-2), ['finding-fix (cut)', 'finding-fix']);
}));

test('a limit puts the task aside with its files; devam finishes it, a closed one cannot go on', () => lab({}, async (l) => {
  const limited = scripted({ acceptance: acceptanceHandler }, l.calls);
  const r = await l.go({}, { dispatcher: { ...limited, async call(w, c, s) {
    if (!s.stepKey.startsWith('produce')) return limited.call(w, c, s);
    write(c.cwd, 'half.mjs', 'export {};\n');
    return { ok: false, reason: 'codex daily call cap reached (40/40)' };
  } } });
  assert.equal(r.status, 'dogrulanmadi');
  assert.match(r.paused ?? '', /cap reached/);
  assert.match(readFileSync(r.reportFile!, 'utf8'), /continue --repo/);
  const on = await l.on(r.taskId, { produce: (c, w, s) => { assert.ok(existsSync(path.join(c.cwd, 'half.mjs'))); return good(c, w, s); }, review: noFindings });
  assert.equal(on.status, 'tamamlandi', JSON.stringify(on.steps));
  await assert.rejects(l.on(r.taskId, {}), /nothing to go on from/);
}));

test('without its hidden tests a task does not go on as if there were none', () => lab({}, async (l) => {
  const { d, there } = l.hang({ acceptance: acceptanceHandler }, 'produce');
  void l.go({}, { dispatcher: d });
  await there;
  died(l.store);
  for (const f of readdirSync(l.hidden)) rmSync(path.join(l.hidden, f), { recursive: true, force: true });
  const r = await l.on(checkpoints(l.store)[0].id, { produce: (c) => { write(c.cwd, 'slug.mjs', CHEAT); return { text: 'done' }; }, review: noFindings });
  assert.equal(r.status, 'basarisiz');
  assert.match(r.steps.at(-1)!.note, /hidden tests of this task are gone/);
}));

const stuck: Handler = (c) => { write(c.cwd, 'slug.mjs', `${CHEAT}// ${Math.random()}\n`); write(c.cwd, 'slug.mjs', "export const slug = (s) => s + '!';\n"); return { text: 'done' }; };

test('the same failure twice: a wrong request goes back to the plan', () => lab({}, async (l) => {
  let asked = '';
  const r = await l.go({ acceptance: acceptanceHandler, produce: stuck, 'plan-return': (c) => { asked = c.prompt; return { output: { cause: 'request', where: 'K1', problem: 'büyük harf ne olacak yazmıyor', who_decides: 'planner', suggestion: 'Büyük harf küçülür.' } }; } });
  assert.equal(r.status, 'beklemede');
  assert.equal(r.replan?.suggestion, 'Büyük harf küçülür.');
  assert.equal(l.calls.at(-1), 'plan-return');
  assert.ok(!asked.includes('handles any title the same way') && HIDDEN.includes('handles any title the same way'), 'the hidden tests are not shown');
  assert.match(readFileSync(r.reportFile!, 'utf8'), /## Back to the plan/);
}));

test('the same failure twice: when the code is wrong, the hint buys one more round, once', () => lab({}, async (l) => {
  const code: Handler = () => ({ output: { cause: 'code', where: 'slug.mjs', problem: 'adds a mark', who_decides: 'planner', suggestion: 'join the words' } });
  let last = '';
  const r = await l.go({ acceptance: acceptanceHandler, produce: (c, w, s) => { last = c.prompt; return c.prompt.includes('join the words') ? good(c, w, s) : stuck(c, w, s); }, 'plan-return': code, review: noFindings });
  assert.equal(r.status, 'tamamlandi', JSON.stringify(r.steps));
  assert.match(last, /adds a mark/);
  l.calls.length = 0;
  const never = await l.go({ acceptance: acceptanceHandler, produce: stuck, 'plan-return': code });
  assert.notEqual(never.status, 'tamamlandi');
  assert.equal(l.calls.filter((c) => c === 'plan-return').length, 1);
}));

const PART = (id: string, more: Partial<Part> = {}): Part => ({ id, request: `write ${id}`, mode: 'quick', risk: 'low', size: 'S', ...more });
const START = { 'a.test.mjs': "import {test} from 'node:test';\ntest('a', () => {});\n" };

test('a cut team keeps the joined part, goes on with the open one, and passes decisions on', () => lab(START, async (l) => {
  const writes: Handler = (c) => { const id = /<request>\nwrite (\w+)/.exec(c.prompt)![1]; write(c.cwd, `${id}.txt`, id); return { text: `ok\nDECISION: ${id} is a file` }; };
  const plain = scripted({ produce: writes }, l.calls);
  let tell = () => {};
  const there = new Promise<void>((ok) => { tell = ok; });
  const cut: Dispatcher = { ...plain, call: (w, c, s) => (c.prompt.includes('<request>\nwrite iki') ? (tell(), new Promise(() => {})) : plain.call(w, c, s)) };
  const o = { repo: l.dir, store: l.store, gates: [NODE_TEST], say: () => {} };
  void runTeam({ ...o, base: 'HEAD', parts: [PART('bir'), PART('iki', { after: ['bir'] }), PART('uc', { after: ['iki'] })], parallel: 1, dispatcher: cut });
  await there;
  const [team, ...rest] = checkpoints(l.store);
  assert.equal(team.kind, 'ekip');
  assert.equal(rest.length, 0, 'its task is not offered apart from it');
  died(l.store);

  const tip = l.g('rev-parse', `proofmill/team-${team.id}`).trim();
  l.g('branch', '-f', `proofmill/team-${team.id}`, l.g('commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'owner').trim());
  await assert.rejects(resumeTeam({ ...o, runId: team.id, dispatcher: scripted({}) }), /was changed after the team stopped/);
  l.g('branch', '-f', `proofmill/team-${team.id}`, 'HEAD'); // set back: the joined part must return
  died(l.store);
  const prompts: string[] = [];
  const r = await resumeTeam({ ...o, runId: team.id, dispatcher: scripted({ produce: (c, w, s) => { prompts.push(c.prompt); return writes(c, w, s); } }) });
  assert.ok(r.ok, JSON.stringify(r.parts));
  assert.deepEqual(l.store.verified('ekip', team.id), { commit: l.g('rev-parse', r.branch!).trim(), base: l.g('rev-parse', 'HEAD').trim(), risk: 'low' });
  assert.deepEqual(prompts.map((p) => /<request>\nwrite (\w+)/.exec(p)![1]), ['iki', 'uc']);
  assert.match(prompts[1], /<earlier_decisions>\n- bir: bir is a file\n- iki: iki is a file/);
  for (const f of ['bir', 'iki', 'uc']) assert.equal(l.g('show', `${r.branch}:${f}.txt`), f);
  assert.equal(checkpoints(l.store).length, 0);
  assert.equal(l.g('worktree', 'list').trim().split('\n').length, 1);
}));

test('a commit the owner puts on the team branch while it works is not overwritten', () => lab(START, async (l) => {
  const r = await runTeam({ repo: l.dir, store: l.store, gates: [NODE_TEST], say: () => {}, base: 'HEAD', parallel: 1, parts: [PART('bir'), PART('iki')], dispatcher: scripted({ produce: (c) => {
    const id = /<request>\nwrite (\w+)/.exec(c.prompt)![1];
    if (id === 'iki') {
      const at = l.g('for-each-ref', '--format=%(refname)', 'refs/heads/proofmill/team-*').trim();
      l.g('update-ref', at, l.g('commit-tree', `${at}^{tree}`, '-p', at, '-m', 'owner').trim());
    }
    write(c.cwd, `${id}.txt`, id);
    return { text: 'ok' };
  } }) });
  assert.deepEqual(r.parts.map((p) => p.state), ['birlesti', 'dal-degisti'], JSON.stringify(r.parts));
  assert.equal(l.g('log', '-1', '--format=%s', r.branch!).trim(), 'owner');
}));

test('a team is not done while a rule of the plan has no passing test', () => lab({ ...START, [PLAN]: '- K1: a\n- K2: b\n' }, async (l) => {
  const o = { repo: l.dir, store: l.store, gates: [NODE_TEST], say: () => {}, base: 'HEAD', parallel: 1 };
  const d = scripted({ produce: (c) => { write(c.cwd, 'k.test.mjs', "import {test} from 'node:test';\ntest('K1: a', () => {});\n"); return { text: 'ok' }; } });
  const r = await runTeam({ ...o, dispatcher: d, parts: [PART('bir')] });
  assert.equal(r.parts[0].ok, true, JSON.stringify(r.parts));
  assert.deepEqual([r.ok, r.untested], [false, ['K2']]);
  assert.equal(l.store.verified('ekip', Number(/team-(\d+)/.exec(r.branch!)![1])), undefined, 'not to be delivered');
  assert.match(readFileSync(r.file, 'utf8'), /Rules without a test[^\n]*\n- K2: b/);
  const part = await runTeam({ ...o, dispatcher: d, parts: [PART('bir'), PART('iki', { rules: ['K2'] })], only: ['bir'] });
  assert.equal(part.ok, true, 'a rule of a part left for later is not missed yet');
}));

test('a part whose request is wrong is shown as going back to the plan; the others go on', () => lab(START, async (l) => {
  const d = scripted({
    acceptance: acceptanceHandler, produce: (c, w, s) => (c.prompt.includes('write kotu') ? stuck(c, w, s) : (write(c.cwd, 'iyi.txt', '1'), { text: 'ok' })),
    'plan-return': () => ({ output: { cause: 'test', where: 'slug', problem: 'çelişki', who_decides: 'owner', suggestion: 'seç' } }),
  });
  const r = await runTeam({ repo: l.dir, store: l.store, gates: [NODE_TEST], say: () => {}, base: 'HEAD', parallel: 1, dispatcher: d, parts: [PART('kotu', { mode: 'feature', risk: 'medium' }), PART('iyi')] });
  assert.deepEqual(r.parts.map((p) => p.state), ['plana-dondu', 'birlesti'], JSON.stringify(r.parts));
}));

test('the commands: kurallar judges the plan by passing tests, devam says when nothing waits', () => {
  const r = repo({ ...START, 'package.json': '{"type":"module","scripts":{"test":"node --test"}}\n', 'k.test.mjs': "import {test} from 'node:test';\ntest('K1: a', () => {});\n", [PLAN]: '- K1: a\n- K2: b\n' });
  const cli = (...a: string[]) => spawnSync(process.execPath, ['src/cli.ts', ...a], { encoding: 'utf8', env: process.env });
  try {
    const rules = cli('kurallar', '--repo', r.dir);
    assert.equal(rules.status, 1, rules.stdout + rules.stderr);
    assert.match(rules.stdout, /✓ K1: a\n✗ K2: b/);
    const none = cli('devam', '--repo', r.dir);
    assert.equal(none.status, 0, none.stdout + none.stderr);
    assert.match(none.stdout, /no work stopped halfway/);
    assert.equal(cli('devam', '--repo', r.dir, '--task', '7').status, 2);
    assert.equal(cli('run', 'feature', '--repo', r.dir, '--rules', 'x', 'y').status, 2);
  } finally {
    rmSync(r.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});
