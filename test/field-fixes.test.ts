// Fixes for the first real task (2026-12-28) and the two outside reviews. No model is called.
import './fake-clis.ts';
import { PolicyError } from '../src/router/policy.ts';
import './own-settings.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Store } from '../src/store/db.ts';
import { runTask, type Mode } from '../src/engine/task.ts';
import { riskOfChange } from '../src/engine/task-types.ts';
import { disputes } from '../src/engine/stages/produce.ts';
import { policyDispatcher, type Dispatcher, type Worker, type WorkerCall } from '../src/engine/dispatch.ts';
import { compareOtherGate, failureSignature } from '../src/gates/baseline.ts';
import type { Gate, GateResult } from '../src/gates/gates.ts';
import { caseNames, declaredTests, weakerThan } from '../src/tests/hidden.ts';
import { fakeAdapter } from '../src/agents/fake.ts';
import { runAgent } from '../src/agents/run.ts';
import { codexAdapter } from '../src/agents/codex.ts';
import { agyAdapter } from '../src/agents/agy.ts';
import { claudeAdapter } from '../src/agents/claude.ts';

process.env.PROOFMILL_GITLEAKS = 'off'; // secret scanning has its own tests
const TEST: Gate = { name: 'test', kind: 'test', cmd: process.execPath, args: ['--test'] };
const HEAD = "import {test} from 'node:test';\nimport assert from 'node:assert';\nimport {slug} from '../slug.mjs';\n";
const RIGHT = `${HEAD}test('slug joins words with dashes', () => assert.equal(slug('Hello World'), 'hello-world'));\n`;
const WRONG = `${HEAD}test('slug joins words with dashes', () => assert.equal(slug('Hello World'), 'hello_world'));\n`;
const HIDDEN = `${HEAD}test('slug works for any title', () => assert.equal(slug('A Longer Title'), 'a-longer-title'));\n`;
const GOOD = "export const slug = (s) => s.toLowerCase().split(' ').join('-');\n";
const NONE = { output: { summary: '', findings: [], missing_context: [] } };

type Answer = { output?: unknown; text?: string; sessionId?: string };
type Handler = (c: WorkerCall, step: string) => Answer;

async function run(handlers: Record<string, Handler>, o: { mode?: Mode; gates?: Gate[]; files?: Record<string, string>; risk?: 'low' | 'medium'; extra?: Partial<Dispatcher>; ui?: boolean } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'proofmill-field-'));
  const hid = mkdtempSync(path.join(os.tmpdir(), 'proofmill-field-h-'));
  process.env.PROOFMILL_HIDDEN_DIR = hid;
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' }).stdout;
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'core.autocrlf', 'false');
  for (const [f, c] of Object.entries({ 'slug.mjs': 'export const slug = (s) => s;\n', 'package.json': '{"type":"module"}\n', ...o.files })) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), c);
  }
  g('add', '-A'); g('commit', '-qm', 'i');
  const store = new Store(':memory:');
  const calls: { step: string; call: WorkerCall }[] = [];
  const gpt: Worker = { role: 'p', agentId: 'codex', model: 'x', family: 'gpt', why: '' };
  const gem: Worker = { role: 'o', agentId: 'agy', model: 'y', family: 'gemini', why: '' };
  const dispatcher: Dispatcher = {
    pick: (role, opts) => {
      if (opts?.notModel) throw new PolicyError('no other model');
      return role.startsWith('produce_') ? gpt : gem;
    },
    async call(w, call, site) {
      calls.push({ step: site.stepKey, call });
      const key = Object.keys(handlers).sort((a, b) => b.length - a.length).find((k) => site.stepKey.startsWith(k));
      if (!key) return { ok: false, reason: `no handler for ${site.stepKey}` };
      const a = handlers[key](call, site.stepKey);
      return { ok: true, result: { agentId: w.agentId, ok: true, output: a.output ?? a.text ?? '', text: a.text ?? '', sessionId: a.sessionId, usage: { estimated: true }, durationMs: 0, exitCode: 0, timedOut: false, rateLimited: false, rawStdout: '', rawStderr: '' } };
    },
    ...o.extra,
  };
  try {
    const report = await runTask({ repo: dir, base: 'HEAD', mode: o.mode ?? 'feature', risk: o.risk, ui: o.ui, request: 'slug(title): lowercase words joined by dashes', dispatcher, store, gates: o.gates ?? [TEST] });
    const show = (f: string) => (report.branch ? g('show', `${report.branch}:${f}`) : '');
    return { report, calls, steps: calls.map((c) => c.step), testFile: show('test/slug.test.mjs'), text: readFileSync(report.reportFile!, 'utf8'), notes: report.steps.map((s) => `${s.step}: ${s.note}`).join('\n') };
  } finally {
    store.close();
    delete process.env.PROOFMILL_HIDDEN_DIR;
    rmSync(dir, { recursive: true, force: true });
    rmSync(hid, { recursive: true, force: true });
  }
}
const acceptance = (visible: string): Handler => () => ({ output: { visible: [{ path: 'test/slug.test.mjs', content: visible }], hidden: [{ path: 'test/slug.hidden.test.mjs', content: HIDDEN }], notes: '' } });
const produce = (code = GOOD, text = 'done'): Handler => (c) => { writeFileSync(path.join(c.cwd, 'slug.mjs'), code); return { text }; };
const CLAIM = 'Done.\nTEST_WRONG: test/slug.test.mjs:4 - the request says dashes, the test wants an underscore';

test('a wrong locked test is corrected once by its writer and the right code passes', async () => {
  const r = await run({ acceptance: acceptance(WRONG), 'test-dispute': () => ({ output: { upheld: true, reason: 'request says dashes', files: [{ path: 'test/slug.test.mjs', content: RIGHT }] } }), produce: produce(GOOD, CLAIM), review: () => NONE });
  assert.equal(r.report.status, 'tamamlandi', r.notes);
  assert.deepEqual(r.steps, ['acceptance', 'produce-0', 'test-dispute', 'review']);
  assert.match(r.testFile, /'hello-world'/);
});

test('a second wrong test can be disputed too, and the judge sees the files the test uses', async () => {
  // The real case of 2026-12-29: one claim was heard, the next wrong test locked the task for good.
  const two = (a: string, b: string) => `${HEAD}test('slug joins words with dashes', () => assert.equal(slug('Hello World'), '${a}'));\ntest('slug of three words', () => assert.equal(slug('A B C'), '${b}'));\n`;
  let round = 0;
  const asked: string[] = [];
  const r = await run({
    acceptance: acceptance(two('hello_world', 'a_b_c')),
    'test-dispute': (c) => { asked.push(c.prompt); return { output: { upheld: true, reason: 'dashes', files: [{ path: 'test/slug.test.mjs', content: two('hello-world', asked.length > 1 ? 'a-b-c' : 'a_b_c') }] } }; },
    produce: (c) => { writeFileSync(path.join(c.cwd, 'slug.mjs'), `${GOOD}// ${round++}\n`); return { text: `TEST_WRONG: test/slug.test.mjs:${round + 3} - dashes, not underscores` }; },
    review: () => NONE,
  });
  assert.equal(r.report.status, 'tamamlandi', r.notes);
  assert.deepEqual(r.steps, ['acceptance', 'produce-0', 'test-dispute', 'produce-1', 'test-dispute', 'review']);
  assert.match(asked[0], /<project_files>[\s\S]*## slug\.mjs\nexport const slug = \(s\) => s;/);
});

test('when the third model blames a locked test, its writer corrects it and the finished code is kept', async () => {
  const r = await run({
    acceptance: acceptance(WRONG), produce: produce(GOOD),
    'plan-return': () => ({ output: { cause: 'test', where: 'test/slug.test.mjs:4', problem: 'wants an underscore', who_decides: 'planner', suggestion: 'expect hello-world' } }),
    'test-dispute': () => ({ output: { upheld: true, reason: 'dashes', files: [{ path: 'test/slug.test.mjs', content: RIGHT }] } }),
    review: () => NONE,
  });
  assert.equal(r.report.status, 'tamamlandi', r.notes);
  assert.equal(r.report.replan, undefined);
});

test('a hidden test that is wrong is corrected by its writer; one that only gets softer is not', async () => {
  const bad = HIDDEN.replace('a-longer-title', 'a_longer_title');
  const go = (content: string) => run({
    acceptance: () => ({ output: { visible: [{ path: 'test/slug.test.mjs', content: RIGHT }], hidden: [{ path: 'test/slug.hidden.test.mjs', content: bad }], notes: '' } }),
    'produce-hidden': produce(`${GOOD}// general\n`), produce: produce(GOOD),
    'hidden-dispute': () => ({ output: { upheld: true, reason: 'secret: a_longer_title', files: [{ path: 'test/slug.hidden.test.mjs', content }] } }),
    review: () => NONE,
  });
  const right = await go(HIDDEN);
  assert.equal(right.report.status, 'tamamlandi', right.notes);
  assert.doesNotMatch(right.notes, /a_longer_title/, 'nothing about the hidden test gets out');
  const soft = await go(`${HEAD}test('slug works for any title', () => assert.equal(typeof slug('A Longer Title'), 'string'));\n`);
  assert.equal(soft.report.status, 'dogrulanmadi');
  assert.match(soft.notes, /pass without the change/);
});

test('a dispute may not weaken the test: dropped cases or a test that passes without the change', async () => {
  const empty = await run({ acceptance: acceptance(WRONG), 'test-dispute': () => ({ output: { upheld: true, reason: 'x', files: [{ path: 'test/slug.test.mjs', content: HEAD }] } }), produce: produce(GOOD, CLAIM) });
  assert.notEqual(empty.report.status, 'tamamlandi');
  assert.match(empty.notes, /drops test cases/);
  const vacuous = await run({ acceptance: acceptance(WRONG), 'test-dispute': () => ({ output: { upheld: true, reason: 'x', files: [{ path: 'test/slug.test.mjs', content: `${HEAD}test('slug joins words with dashes', () => assert.ok(slug));\n` }] } }), produce: produce(GOOD, CLAIM) });
  assert.notEqual(vacuous.report.status, 'tamamlandi');
  assert.match(vacuous.notes, /prove nothing/);
});

test('a rewritten test may not hide one softened case behind another red one', async () => {
  const other = "test('slug of three words', () => assert.equal(slug('A B C'), 'a-b-c'));\n";
  const soft = `${HEAD}test('slug joins words with dashes', () => assert.ok(slug('Hello World')));\n${other}`;
  const r = await run({ acceptance: acceptance(WRONG + other), 'test-dispute': () => ({ output: { upheld: true, reason: 'x', files: [{ path: 'test/slug.test.mjs', content: soft }] } }), produce: produce(GOOD, CLAIM) });
  assert.notEqual(r.report.status, 'tamamlandi');
  assert.match(r.notes, /no longer needs the change: slug joins words/);

  assert.deepEqual(caseNames(`test('a "b"', x);\n  it("it's", x);\ntest(\`n \${i}\`, x);\ndef test_c():\n`), ['a "b"', "it's", 'test_c']);
  assert.equal(weakerThan(RIGHT, RIGHT.replace('hello-world', 'x')), undefined);
  assert.match(weakerThan(RIGHT, RIGHT.replace('joins words', 'joins'))!, /drops test cases/);
  assert.match(weakerThan("test('a', () => { assert.ok(1); assert.equal(1, 1); });", "test('a', () => { assert.ok(1); });")!, /fewer checks \(1 instead of 2\)/);
});

test('a type fix that drops cases is not used', async () => {
  const tsc: Gate = { name: 'typecheck', kind: 'typecheck', cmd: process.execPath, args: ['-e', "const fs=require('node:fs');const f='test/slug.test.mjs';if(fs.existsSync(f)&&fs.readFileSync(f,'utf8').includes('itemIndex')){console.log(f+\"(5,3): error TS2339: Property 'itemIndex' does not exist\");process.exit(1)}"] };
  const two = `${RIGHT}test('slug keeps itemIndex', () => assert.equal(slug('A B'), 'a-b'));\n`;
  const r = await run({ acceptance: acceptance(two), 'tests-answer': () => ({ output: { answers: [{ accepted: true, why: '' }], edits: [], visible: [{ path: 'test/slug.test.mjs', content: RIGHT }], hidden: [] } }), produce: produce(), review: () => NONE }, { gates: [TEST, tsc] });
  assert.match(r.notes, /is not used: it drops test cases: slug keeps itemIndex/);
  assert.notEqual(r.report.status, 'tamamlandi');
});

test('a hidden case the runner never ran blocks, even when another case ran twice', async () => {
  const hidden = `${HEAD}for (const t of ['A B', 'C D', 'E F'])\n  test(\`slug of \${t}\`, () => assert.ok(slug(t).includes('-')));\nif (process.env.NEVER_SET)\n  test('slug of an empty title', () => assert.equal(slug(''), ''));\n`;
  const go = (writer: Record<string, Handler>) => run({ acceptance: () => ({ output: { visible: [{ path: 'test/slug.test.mjs', content: RIGHT }], hidden: [{ path: 'test/slug.hidden.test.mjs', content: hidden }], notes: '' } }), ...writer, produce: produce(), review: () => NONE });
  const r = await go({});
  assert.equal(r.report.status, 'dogrulanmadi', r.notes);
  assert.match(r.notes, /1 hidden test\(s\) never ran/);
  // The code cannot make it run: its writer is asked, not the producer.
  const mended = await go({ 'hidden-dispute': (c) => { assert.match(c.prompt, /Never ran: slug of an empty title/); return { output: { upheld: true, reason: 'x', files: [{ path: 'test/slug.hidden.test.mjs', content: hidden.replace('if (process.env.NEVER_SET)\n  ', '') }] } }; } });
  assert.equal(mended.report.status, 'tamamlandi', mended.notes);
  assert.ok(!mended.steps.includes('produce-hidden'));
});

test('a worker that writes nothing stops the task at once, with its own words in the report', async () => {
  const r = await run({ acceptance: acceptance(RIGHT), produce: () => ({ text: 'every command failed: access denied' }) });
  assert.equal(r.report.status, 'basarisiz');
  assert.deepEqual(r.steps, ['acceptance', 'produce-0']);
  assert.match(r.text, /access denied/);
});

test('a fix round continues the same session and sends only the failure', async () => {
  let n = 0;
  const r = await run({ acceptance: acceptance(RIGHT), produce: (c, s) => ({ ...produce(n++ ? GOOD : "export const slug = (s) => s.toLowerCase();\n")(c, s), sessionId: 's1' }), review: () => NONE }, { extra: { canResume: () => true } });
  assert.equal(r.report.status, 'tamamlandi', r.notes);
  const second = r.calls.find((c) => c.step === 'produce-1')!.call;
  assert.equal(second.resumeSession, 's1');
  assert.doesNotMatch(second.prompt, /<repo_map>|<acceptance_tests>/);
  assert.match(second.prompt, /<failures>/);
});

test('questions answered from a packet get no tools and an empty folder, never the task tree', async () => {
  const r = await run({ acceptance: acceptance(RIGHT), produce: produce(), review: (c) => { assert.equal(c.toolFree, true); assert.equal(c.disposableCwd, true); assert.doesNotMatch(c.cwd, /worktrees/); return NONE; } });
  assert.equal(r.report.status, 'tamamlandi', r.notes);
});

const lint = (js: string): Gate => ({ name: 'lint', kind: 'lint', cmd: process.execPath, args: ['-e', js] });
test('a check that was already red may not hide new breakage, and the report says it is red', async () => {
  const same = await run({ produce: produce(), review: () => NONE }, { risk: 'low', files: { 'test/a.test.mjs': RIGHT }, gates: [TEST, lint("console.log('old problem');process.exit(1)")] });
  assert.equal(same.report.status, 'tamamlandi', same.notes);
  assert.match(same.notes, /red before the task and still are: lint/);
  assert.doesNotMatch(same.notes, /final: all gates pass/);
  const worse = await run({ produce: produce(), review: () => NONE }, { risk: 'low', files: { 'test/a.test.mjs': RIGHT }, gates: [TEST, lint("const s=require('node:fs').readFileSync('slug.mjs','utf8');console.log(s.length>40?'new problem':'old problem');process.exit(1)")] });
  assert.notEqual(worse.report.status, 'tamamlandi');
  assert.match(worse.notes, /fails differently/);
});

test('compareOtherGate ignores only times and work folders', () => {
  const g = (signature: string, ok = false): GateResult => ({ gate: 'x', kind: 'lint', ok, valid: true, exitCode: 1, text: '', stateId: 's', signature });
  assert.equal(compareOtherGate(g('a'), g('a')).blocking, false);
  assert.equal(compareOtherGate(g('a'), g('b')).blocking, true);
  assert.equal(compareOtherGate(g('', true), g('a')).blocking, true);
  assert.equal(compareOtherGate(g('a'), g('', true)).blocking, false);
  const same = (a: string, b: string) => failureSignature(a) === failureSignature(b);
  assert.ok(same('✖ x (12.5ms)\nbuilt in 300ms\nduration_ms 4.1', '✖ x (9ms)\nbuilt in 1.2s\nduration_ms 88'));
  assert.ok(!same("Type '1s' is not assignable", "Type '2s' is not assignable"));
  const robot = { ...g('a'), kind: 'play' as const };
  assert.equal(compareOtherGate(robot, robot).blocking, true, 'a flow written for this task may not stay red');
});

test('an unproven high finding waits for a decision instead of passing silently', async () => {
  const r = await run({ acceptance: acceptance(RIGHT), produce: produce(), review: () => ({ output: { summary: '', missing_context: [], findings: [{ severity: 'high', file: 'slug.mjs', line: 1, claim: 'loses accents', evidence: 'e', fix: 'f' }] } }) });
  assert.equal(r.report.status, 'beklemede');
  assert.ok(r.report.asks.some((a) => /unproven high finding .*loses accents/.test(a)));
});

test('invented fields in a new test go back to its writer before the lock', async () => {
  // A stand-in type checker: complains, in tsc's format, while the test uses a field that is not there.
  const tsc: Gate = { name: 'typecheck', kind: 'typecheck', cmd: process.execPath, args: ['-e', "const fs=require('node:fs');const f='test/slug.test.mjs';if(fs.existsSync(f)&&fs.readFileSync(f,'utf8').includes('itemIndex')){console.log(f+\"(5,3): error TS2339: Property 'itemIndex' does not exist\");process.exit(1)}"] };
  const r = await run({ acceptance: acceptance(`${RIGHT}// itemIndex\n`), 'tests-answer': (c) => { assert.match(c.prompt, /\[types\] test\/slug\.test\.mjs: .*TS2339/); return { output: { answers: [{ accepted: true, why: '' }], edits: [{ path: 'test/slug.test.mjs', find: '// itemIndex\n', replace: '' }], visible: [], hidden: [] } }; }, produce: produce(), review: () => NONE }, { gates: [TEST, tsc] });
  assert.equal(r.report.status, 'tamamlandi', r.notes);
  assert.deepEqual(r.steps.slice(0, 2), ['acceptance', 'tests-answer']);
});

test('an account that cannot run commands is left out before any paid call', async () => {
  const store = new Store(':memory:');
  try {
    const policy = { approved: true, pools: { codex: { accounts: ['a', 'b'], cooldownHours: 5 } }, roles: { produce_low: { use: [{ agent: 'pool:codex', model: 'm' }], why: '' } } };
    const d = policyDispatcher(store, policy, [fakeAdapter('a', 'gpt', () => ({})), fakeAdapter('b', 'gpt', () => ({}))], undefined, undefined, async (a) => ({ ok: a.id === 'b', reason: 'x' }));
    const first = d.pick('produce_low');
    if (first.agentId === 'a') { assert.equal((await d.check!(first)).ok, false); assert.equal(d.pick('produce_low').agentId, 'b'); }
    await d.check!({ ...first, agentId: 'a' });
    assert.equal(d.pick('produce_low').agentId, 'b');
  } finally { store.close(); }
  const stuck = await run({}, { extra: { check: async () => ({ ok: false, reason: 'sandbox refused' }) } });
  assert.equal(stuck.report.status, 'basarisiz');
  assert.deepEqual(stuck.steps, []);
  assert.match(stuck.notes, /sandbox refused/);
});

test('a running call is measured: over the limit it is stopped and counted, and a timeout is counted too', async () => {
  const { codexMeter } = await import('../src/agents/codex.ts');
  const { claudeSpent } = await import('../src/agents/claude.ts');
  const { execInvocation, finish } = await import('../src/agents/run.ts');
  const said = (id: string, n: number) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 1000, output_tokens: n } } });
  assert.deepEqual(claudeSpent([said('a', 5), said('a', 5), said('b', 7), '{"type":"assi'].join('\n')), { inputTokens: 200, cachedInputTokens: 2000, outputTokens: 12, estimated: false });

  const home = mkdtempSync(path.join(os.tmpdir(), 'proofmill-meter-'));
  try {
    const id = '11111111-2222-3333-4444-555555555555';
    const file = path.join(home, 'sessions/2026/12/31', `rollout-x-${id}.jsonl`);
    const count = (i: number, c: number, o: number) => `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: i, cached_input_tokens: c, output_tokens: o } } } })}\n`;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, count(1000, 0, 10));
    const started = JSON.stringify({ type: 'thread.started', thread_id: id });
    const fresh = codexMeter(home, undefined);
    assert.equal(fresh(''), undefined);
    assert.equal(fresh(started)!.inputTokens, 1000);
    const again = codexMeter(home, id);
    writeFileSync(file, count(1000, 0, 10) + count(5000, 3000, 50));
    assert.deepEqual(again(started), { inputTokens: 4000, cachedInputTokens: 3000, outputTokens: 40, estimated: false });
  } finally { rmSync(home, { recursive: true, force: true }); }

  const wait = { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'] };
  const env = process.env as Record<string, string>;
  const read = () => ({ inputTokens: 900, cachedInputTokens: 500, outputTokens: 100, estimated: false });
  const over = await execInvocation(wait, os.tmpdir(), env, 50_000, undefined, { read, family: 'gpt', max: 400, everyMs: 50 });
  const r = finish(codexAdapter('codex', home), { prompt: 'p', cwd: '.', mode: 'write', timeoutMs: 1 }, over);
  assert.equal(r.ok, false);
  assert.match(r.error!, /^project token limit: this call had used 550 tokens and only 400 were left/);
  assert.equal(r.usage.inputTokens, 900);
  const late = await execInvocation(wait, os.tmpdir(), env, 700, undefined, { read, family: 'gpt', max: 1000, everyMs: 50 });
  assert.equal(late.braked, undefined);
  assert.equal(finish(codexAdapter('codex', home), { prompt: 'p', cwd: '.', mode: 'write', timeoutMs: 700 }, late).usage.inputTokens, 900, 'what a call that ran out of time used is not lost');
});

test('the tool brake stops an exploring agent; packet flags reach each CLI', async () => {
  const chatty = { ...fakeAdapter('chatty', 'gpt', () => ({})), toolUse: (l: string) => /^tool (\d+)/.exec(l)?.[1] };
  chatty.build = () => ({ command: process.execPath, args: ['-e', "let i=0;setInterval(()=>console.log('tool '+i++),20)"] });
  const started = Date.now();
  const r = await runAgent(chatty, { prompt: 'p', cwd: os.tmpdir(), disposableCwd: true, mode: 'read', timeoutMs: 30_000, maxToolCalls: 3 });
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /more than 3 tool use/);
  assert.ok(Date.now() - started < 15_000);

  const call = { prompt: 'p', cwd: 'C:/x', mode: 'read' as const, timeoutMs: 1000, model: 'm', toolFree: true };
  const codex = codexAdapter('codex', 'h');
  const args = codex.build(call, '.').args.join(' ');
  assert.match(args, /web_search="disabled"/);
  assert.match(args, /--disable shell_tool/);
  assert.match(codex.build({ ...call, toolFree: false, web: true }, '.').args.join(' '), /web_search="live"/);
  const resumed = codex.build({ ...call, toolFree: false, mode: 'write', resumeSession: '01a2bbf6-9d3a-7a92-941b-1bd2427f690b' }, '.').args;
  assert.ok(resumed.includes('resume') && !resumed.includes('-C') && resumed.includes('sandbox_mode="workspace-write"'));
  assert.throws(() => codex.build({ ...call, resumeSession: '--last' }, '.'), /bad session id/);
  assert.equal(codex.toolUse!('{"type":"item.started","item":{"id":"item_3","type":"command_execution"}}'), 'item_3');
  assert.equal(codex.toolUse!('{"type":"item.completed","item":{"id":"item_0","type":"agent_message"}}'), undefined);
  assert.equal(agyAdapter().toolUse!('{"event":"step_update","step_update":{"step_index":4,"step_type":"view_file"}}'), '4');
  assert.equal(agyAdapter().toolUse!('{"event":"step_update","step_update":{"step_index":1,"step_type":"agent_response"}}'), undefined);
  const cl = claudeAdapter().build(call, '.').args;
  assert.equal(cl[cl.indexOf('--tools') + 1], '');
  assert.ok(!cl.includes('--allowedTools'));
});

test('the report counts fresh and cached tokens apart, per step', () => {
  const store = new Store(':memory:');
  try {
    const runId = store.createRun({ mode: 'quick', title: 't', budgetCalls: 3 });
    const taskId = store.createTask({ runId, title: 't', risk: 'low', budgetCalls: 3, verifyReserve: 1 });
    store.db.prepare("INSERT INTO calls (run_id, task_id, step_key, agent_id, family, kind, status, input_tokens, cached_input_tokens, output_tokens, estimated, ok, duration_ms, timed_out, rate_limited) VALUES (?, ?, 'produce-0', 'codex', 'gpt', 'produce', 'done', 1000, 700, 40, 0, 1, 5, 0, 0)").run(runId, taskId);
    assert.deepEqual(store.spendOf(taskId), [{ step: 'produce-0', agent: 'codex', input: 1000, cached: 700, output: 40, estimated: false }]);
  } finally { store.close(); }
});

test('small rules: risk by path, dispute lines, hidden test count', async () => {
  assert.equal(riskOfChange(['src/game/secret-tasks.ts', 'src/policyholder.ts']), 'low');
  for (const f of ['config/secrets.ts', 'src/auth/login.ts', 'db/1.sql', 'supabase/x.ts', 'policies/a.ts', '.github/workflows/a.yml']) assert.equal(riskOfChange([f]), 'high', f);
  assert.deepEqual(disputes(`x\n${CLAIM.split('\n')[1]}\nTEST_WRONG: other.ts:1 - y`, ['test/slug.test.mjs']).length, 1);
  assert.equal(declaredTests({ a: "test('a', () => {});\nit('b', () => {});\ntest.skip('c', () => {});\n" }), 2);
});
